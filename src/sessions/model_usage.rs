//! Read omp's model usage index without taking a SQLite lock.
//!
//! The daemon deliberately does not depend on SQLite: the model picker and the
//! provider list only need a few columns from two small tables, so it reads
//! the database file and walks the ordinary SQLite table b-tree. A malformed,
//! changing, missing, or unsupported database is treated as no history; model
//! browsing must never be allowed to make omp unavailable.

use std::{
    borrow::Cow,
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_BTREE_DEPTH: usize = 32;
/// Largest record reassembled from overflow pages. The columns this module
/// reads sit in rows far below this; anything bigger is skipped, not read.
const MAX_RECORD_BYTES: usize = 1024 * 1024;
/// SQLite's own floor for a page's usable size; smaller values are corrupt.
const MIN_USABLE: usize = 480;

/// One decoded column of a record, borrowing its text straight out of the
/// record bytes (the page buffer, or the reassembled record when it spilled
/// onto overflow pages), so decoding copies nothing; callers materialize only
/// the values they keep.
#[derive(Debug)]
enum Field<'a> {
    Text(&'a str),
    Integer(i64),
    Null,
    Other,
}

#[derive(Debug)]
struct Usage {
    key: String,
    last_used_at: i64,
}

/// Where omp's `agent.db` may live, best first: the native location omp itself
/// resolves (profile, `PI_CODING_AGENT_DIR`, `XDG_DATA_HOME`; see
/// [`crate::paths::omp_agent_db_path`]), then beside the configured sessions
/// root, which is where older omp releases kept it. Only the first file that
/// exists is read, so a stale copy left at an old location never shadows the
/// live one.
pub fn agent_db_candidates(sessions_root: &Path, home: &Path) -> Vec<PathBuf> {
    candidates_from(crate::paths::omp_agent_db_path(home), sessions_root)
}

fn candidates_from(native: Option<PathBuf>, sessions_root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::with_capacity(2);
    out.extend(native);
    if let Some(beside) = sessions_root.parent().map(|p| p.join("agent.db"))
        && !out.contains(&beside)
    {
        out.push(beside);
    }
    out
}

/// Return model keys in omp's most-recently-used order.
///
/// The database is opened and read once, then closed before this function
/// returns.
pub fn recent_model_keys(candidates: &[PathBuf]) -> Vec<String> {
    load_db(candidates).map_or_else(Vec::new, |db| read_usage(&db))
}

/// Providers holding a usable stored credential (`auth_credentials` rows that
/// are not disabled), sorted and de-duplicated. Columns are located by name in
/// the table's own schema, because their order differs between omp releases
/// and between fresh and migrated stores. Only the provider and disabled
/// columns are kept. The credential column is only stepped over: its bytes are
/// never copied out, returned or logged (a row that spilled onto overflow
/// pages is buffered in memory while it is read, and dropped with it).
pub fn signed_in_providers(candidates: &[PathBuf]) -> Vec<String> {
    load_db(candidates)
        .and_then(|db| read_signed_in(&db))
        .unwrap_or_default()
}

/// The first candidate that is a non-empty, not oversized file, with its
/// committed WAL frames merged in. File sizes from metadata are racy for a
/// database omp is writing, so every read is capped at the limit itself.
fn load_db(candidates: &[PathBuf]) -> Option<Vec<u8>> {
    let db_path = candidates
        .iter()
        .find(|path| std::fs::metadata(path).is_ok_and(|m| m.is_file()))?;
    let mut bytes = read_capped(db_path)?;
    if bytes.is_empty() {
        return None;
    }
    // omp uses WAL mode. Merge only complete frames through the last commit;
    // otherwise a raw main-file read can lag behind the terminal's latest
    // model selection while it is writing the usage index.
    let mut wal_path = db_path.clone().into_os_string();
    wal_path.push("-wal");
    if let Some(wal) = read_capped(Path::new(&wal_path)) {
        merge_wal(&mut bytes, &wal);
    }
    Some(bytes)
}

/// The whole file, or `None` when it cannot be read or exceeds
/// `MAX_DATABASE_BYTES`.
fn read_capped(path: &Path) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    let hint = file
        .metadata()
        .map_or(0, |m| m.len().min(MAX_DATABASE_BYTES));
    let mut bytes = Vec::with_capacity(usize::try_from(hint).ok()?);
    file.by_ref()
        .take(MAX_DATABASE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_DATABASE_BYTES).then_some(bytes)
}

fn merge_wal(db: &mut Vec<u8>, wal: &[u8]) {
    if wal.len() < 32 {
        return;
    }
    let magic = read_u32(wal, 0);
    if magic != Some(0x377f0682) && magic != Some(0x377f0683) {
        return;
    }
    let Some(wal_page_size) = read_u32(wal, 8)
        .and_then(|n| usize::try_from(n).ok())
        .and_then(decode_page_size)
    else {
        return;
    };
    if db.len() < 100 {
        return;
    }
    // WAL frames index the SAME page grid as the main file, so a frame laid
    // out for another page size describes pages this database does not have.
    let db_raw_page_size = u16::from_be_bytes([db[16], db[17]]) as usize;
    if decode_page_size(db_raw_page_size) != Some(wal_page_size) {
        return;
    }
    let salt1 = read_u32(wal, 16);
    let salt2 = read_u32(wal, 20);
    let Some(frame_size) = 24usize.checked_add(wal_page_size) else {
        return;
    };
    let frame_count = (wal.len() - 32) / frame_size;
    let mut last_commit = None;
    for index in 0..frame_count {
        let at = 32 + index * frame_size;
        if read_u32(wal, at + 8) != salt1 || read_u32(wal, at + 12) != salt2 {
            continue;
        }
        if read_u32(wal, at + 4).unwrap_or(0) != 0 {
            last_commit = Some(index);
        }
    }
    let Some(last_commit) = last_commit else {
        return;
    };
    let commit_at = 32 + last_commit * frame_size;
    let Some(db_pages) = read_u32(wal, commit_at + 4).and_then(|n| usize::try_from(n).ok()) else {
        return;
    };
    let Some(target_len) = db_pages.checked_mul(wal_page_size) else {
        return;
    };
    if db_pages == 0 || target_len < 100 || target_len as u64 > MAX_DATABASE_BYTES {
        return;
    }
    let mut latest: HashMap<u32, usize> = HashMap::new();
    for index in 0..=last_commit {
        let at = 32 + index * frame_size;
        if read_u32(wal, at + 8) == salt1
            && read_u32(wal, at + 12) == salt2
            && let Some(page) = read_u32(wal, at)
            && page > 0
            && usize::try_from(page).ok().is_some_and(|p| p <= db_pages)
        {
            latest.insert(page, at + 24);
        }
    }
    db.resize(target_len, 0);
    for (page, source) in latest {
        let Some(page) = usize::try_from(page).ok() else {
            continue;
        };
        let Some(target) = page
            .checked_sub(1)
            .and_then(|p| p.checked_mul(wal_page_size))
        else {
            continue;
        };
        let Some(end) = target.checked_add(wal_page_size) else {
            continue;
        };
        if end <= db.len()
            && source
                .checked_add(wal_page_size)
                .is_some_and(|end| end <= wal.len())
        {
            db[target..end].copy_from_slice(&wal[source..source + wal_page_size]);
        }
    }
}

/// A table located through `sqlite_schema`: its b-tree root and the page
/// geometry needed to walk it, plus its `CREATE TABLE` text.
struct Table {
    page_size: usize,
    usable: usize,
    root: u32,
    sql: Option<String>,
}

/// Locate the table named `table`; `None` when the file is not a readable
/// SQLite database or has no such table.
fn open_table(db: &[u8], table: &str) -> Option<Table> {
    if db.len() < 100 || &db[..16] != b"SQLite format 3\0" {
        return None;
    }
    let page_size = decode_page_size(u16::from_be_bytes([db[16], db[17]]) as usize)?;
    let reserved = db[20] as usize;
    if reserved >= page_size {
        return None;
    }
    let usable = page_size - reserved;
    if usable < MIN_USABLE {
        return None;
    }
    let mut found = None;
    let mut seen = Vec::new();
    walk_table(db, page_size, usable, 1, 0, &mut seen, &mut |fields| {
        if found.is_some() {
            return;
        }
        let (
            Some(&Field::Text(kind)),
            Some(&Field::Text(name)),
            Some(&Field::Text(_table_name)),
            Some(&Field::Integer(page)),
        ) = (fields.first(), fields.get(1), fields.get(2), fields.get(3))
        else {
            return;
        };
        if kind == "table"
            && name == table
            && let Ok(root) = u32::try_from(page)
            && root > 0
        {
            let sql = match fields.get(4) {
                Some(&Field::Text(sql)) => Some(sql.to_owned()),
                _ => None,
            };
            found = Some(Table {
                page_size,
                usable,
                root,
                sql,
            });
        }
    });
    found
}

/// Visit every decodable row of `table`. Rows are skipped, never guessed at,
/// when they cannot be decoded.
fn walk_rows<F: FnMut(&[Field<'_>])>(db: &[u8], table: &Table, mut visit: F) {
    let mut seen = Vec::new();
    walk_table(
        db,
        table.page_size,
        table.usable,
        table.root,
        0,
        &mut seen,
        &mut visit,
    );
}

fn read_usage(db: &[u8]) -> Vec<String> {
    let Some(table) = open_table(db, "model_usage") else {
        return Vec::new();
    };
    let mut rows: Vec<Usage> = Vec::new();
    walk_rows(db, &table, |fields| {
        let (Some(&Field::Text(key)), Some(&Field::Integer(last_used_at))) =
            (fields.first(), fields.get(1))
        else {
            return;
        };
        if !key.is_empty() {
            rows.push(Usage {
                key: key.to_owned(),
                last_used_at,
            });
        }
    });
    rows.sort_by(|a, b| {
        b.last_used_at
            .cmp(&a.last_used_at)
            .then_with(|| a.key.cmp(&b.key))
    });
    rows.into_iter().map(|row| row.key).collect()
}

/// `None` when there is no readable `auth_credentials` table whose own schema
/// names a `provider` column; no column is ever assumed by position.
fn read_signed_in(db: &[u8]) -> Option<Vec<String>> {
    let table = open_table(db, "auth_credentials")?;
    let columns = column_names(table.sql.as_deref()?)?;
    let find = |name: &str| columns.iter().position(|c| c.eq_ignore_ascii_case(name));
    let provider_at = find("provider")?;
    // omp disables a credential by writing any non-NULL `disabled_cause`.
    // Stores from before that column existed used `disabled INTEGER` (1 = off).
    // A column added later by ALTER TABLE is absent from rows written before it
    // (SQLite stores them short), which reads as NULL.
    let cause_at = find("disabled_cause");
    let legacy_at = if cause_at.is_none() {
        find("disabled")
    } else {
        None
    };
    let mut providers = std::collections::BTreeSet::new();
    walk_rows(db, &table, |fields| {
        let Some(&Field::Text(provider)) = fields.get(provider_at) else {
            return;
        };
        let disabled = match (cause_at, legacy_at) {
            (Some(at), _) => !matches!(fields.get(at), None | Some(Field::Null)),
            (None, Some(at)) => matches!(fields.get(at), Some(Field::Integer(1))),
            (None, None) => false,
        };
        if !provider.is_empty() && !disabled {
            providers.insert(provider.to_owned());
        }
    });
    Some(providers.into_iter().collect())
}

/// Skip one lexical unit of SQL text starting at `at`: a quoted string or
/// identifier (`'…'`, `"…"`, `` `…` ``, `[…]`, with doubled-quote escapes), a
/// comment, or a single byte. Returns the index just past it.
fn skip_lexeme(sql: &[u8], at: usize) -> usize {
    let close = match sql[at] {
        b'\'' => b'\'',
        b'"' => b'"',
        b'`' => b'`',
        b'[' => b']',
        b'-' if sql.get(at + 1) == Some(&b'-') => {
            return sql[at..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(sql.len(), |n| at + n + 1);
        }
        b'/' if sql.get(at + 1) == Some(&b'*') => {
            return sql[at + 2..]
                .windows(2)
                .position(|w| w == b"*/")
                .map_or(sql.len(), |n| at + 2 + n + 2);
        }
        _ => return at + 1,
    };
    let mut i = at + 1;
    while i < sql.len() {
        if sql[i] == close {
            if close != b']' && sql.get(i + 1) == Some(&close) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    sql.len()
}

/// Column names of a `CREATE TABLE name (…)` statement, in declaration order,
/// which is also their order in every stored record. Table constraints are not
/// columns. `None` when the text has no parenthesised column list.
fn column_names(sql: &str) -> Option<Vec<String>> {
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] != b'(' {
        i = skip_lexeme(bytes, i);
    }
    if i >= bytes.len() {
        return None;
    }
    let mut names = Vec::new();
    let mut depth = 0usize;
    let mut item_start = i + 1;
    while i < bytes.len() {
        let next = skip_lexeme(bytes, i);
        if next > i + 1 {
            i = next;
            continue;
        }
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    names.extend(column_name(&sql[item_start..i]));
                    return (!names.is_empty()).then_some(names);
                }
            }
            b',' if depth == 1 => {
                names.extend(column_name(&sql[item_start..i]));
                item_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The column a single definition declares; `None` for a table constraint.
fn column_name(item: &str) -> Option<String> {
    let bytes = item.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if matches!(bytes[i], b'-' | b'/') && skip_lexeme(bytes, i) > i + 1 {
            i = skip_lexeme(bytes, i);
        } else {
            break;
        }
    }
    let first = *bytes.get(i)?;
    if matches!(first, b'"' | b'`' | b'[' | b'\'') {
        let end = skip_lexeme(bytes, i);
        let inner = item.get(i + 1..end.checked_sub(1)?)?;
        if first == b'[' {
            return Some(inner.to_owned());
        }
        let quote = first as char;
        return Some(inner.replace(&format!("{quote}{quote}"), &quote.to_string()));
    }
    let word_end = bytes[i..]
        .iter()
        .position(|b| b.is_ascii_whitespace() || *b == b'(')
        .map_or(bytes.len(), |n| i + n);
    let word = &item[i..word_end];
    if word.is_empty()
        || ["constraint", "primary", "unique", "check", "foreign"]
            .iter()
            .any(|keyword| word.eq_ignore_ascii_case(keyword))
    {
        return None;
    }
    Some(word.to_owned())
}

fn walk_table<F: FnMut(&[Field<'_>])>(
    db: &[u8],
    page_size: usize,
    usable: usize,
    page: u32,
    depth: usize,
    seen: &mut Vec<u32>,
    visit: &mut F,
) {
    if page == 0 || depth > MAX_BTREE_DEPTH || seen.contains(&page) {
        return;
    }
    let Some(start) = page_offset(db, page_size, page) else {
        return;
    };
    let page_base = start - if page == 1 { 100 } else { 0 };
    let Some(&flags) = db.get(start) else {
        return;
    };
    seen.push(page);
    match flags {
        0x05 => {
            let Some(header_end) = start.checked_add(12) else {
                return;
            };
            let Some(&count_hi) = db.get(start + 3) else {
                return;
            };
            let Some(&count_lo) = db.get(start + 4) else {
                return;
            };
            let count = u16::from_be_bytes([count_hi, count_lo]) as usize;
            let Some(rightmost) = read_u32(db, start + 8) else {
                return;
            };
            for index in 0..count {
                let Some(ptr_at) = start.checked_add(12 + index * 2) else {
                    return;
                };
                let Some(cell_at) = read_u16(db, ptr_at).map(|v| page_base + v as usize) else {
                    return;
                };
                let Some(child) = read_u32(db, cell_at) else {
                    return;
                };
                walk_table(db, page_size, usable, child, depth + 1, seen, visit);
            }
            if header_end <= db.len() {
                walk_table(db, page_size, usable, rightmost, depth + 1, seen, visit);
            }
        }
        0x0d => {
            let Some(count_hi) = db.get(start + 3) else {
                return;
            };
            let Some(count_lo) = db.get(start + 4) else {
                return;
            };
            let count = u16::from_be_bytes([*count_hi, *count_lo]) as usize;
            for index in 0..count {
                let Some(ptr_at) = start.checked_add(8 + index * 2) else {
                    return;
                };
                let Some(cell_at) = read_u16(db, ptr_at).map(|v| page_base + v as usize) else {
                    return;
                };
                let Some(payload) =
                    read_leaf_cell(db, page_size, usable, cell_at, page_base + usable)
                else {
                    continue;
                };
                if let Some(fields) = decode_record(&payload) {
                    visit(&fields);
                }
            }
        }
        _ => {}
    }
}

fn page_offset(db: &[u8], page_size: usize, page: u32) -> Option<usize> {
    let page = usize::try_from(page).ok()?.checked_sub(1)?;
    // The boundary is the WHOLE page, measured from the page BASE. Page 1's
    // first 100 bytes are the file header, so that offset is added only after
    // the page itself is proven to lie inside the file; measuring after the
    // add would accept a page whose tail is missing, and the walk below would
    // then read cell offsets off the end of a truncated write.
    let base = page.checked_mul(page_size)?;
    if base.checked_add(page_size)? > db.len() {
        return None;
    }
    Some(base + if page == 0 { 100 } else { 0 })
}

/// A table-leaf cell's record bytes. A record too long for its page continues
/// on a chain of overflow pages; it is reassembled (bounded by
/// `MAX_RECORD_BYTES`) so columns stored after a large one, such as a
/// credential's disabled marker after its data, stay readable. A broken
/// chain drops the row.
fn read_leaf_cell(
    db: &[u8],
    page_size: usize,
    usable: usize,
    at: usize,
    page_end: usize,
) -> Option<Cow<'_, [u8]>> {
    let (payload_len, after_len) = read_varint(db, at)?;
    let (_, after_rowid) = read_varint(db, after_len)?;
    let payload_len = usize::try_from(payload_len).ok()?;
    let max_local = usable.checked_sub(35)?;
    if payload_len <= max_local {
        let payload_end = after_rowid.checked_add(payload_len)?;
        if payload_end > db.len() || payload_end > page_end {
            return None;
        }
        return Some(Cow::Borrowed(&db[after_rowid..payload_end]));
    }
    if payload_len > MAX_RECORD_BYTES {
        return None;
    }
    let min_local = ((usable - 12) * 32 / 255).checked_sub(23)?;
    let spill = usable - 4;
    let mut local = min_local + (payload_len - min_local) % spill;
    if local > max_local {
        local = min_local;
    }
    let local_end = after_rowid.checked_add(local)?;
    if local_end.checked_add(4)? > page_end.min(db.len()) {
        return None;
    }
    let mut record = Vec::with_capacity(payload_len);
    record.extend_from_slice(&db[after_rowid..local_end]);
    let mut next = read_u32(db, local_end)?;
    while record.len() < payload_len {
        if next <= 1 {
            return None;
        }
        let start = page_offset(db, page_size, next)?;
        let take = spill.min(payload_len - record.len());
        record.extend_from_slice(db.get(start + 4..start + 4 + take)?);
        next = read_u32(db, start)?;
    }
    Some(Cow::Owned(record))
}

/// Decode one record's columns, borrowing any text straight out of `payload`.
///
/// The header's serial types and the record body are walked in a single pass:
/// each body's start depends only on the widths already decoded, so buffering
/// the serial types first would allocate a second `Vec` per record for no
/// gain. Every rejection here — a header that does not end exactly on
/// `header_len`, a body that runs past the payload, an unknown serial type, or
/// text that is not valid UTF-8 — still drops the whole record, which is the
/// same set of records a two-pass walk would have accepted.
fn decode_record(payload: &[u8]) -> Option<Vec<Field<'_>>> {
    let (header_len, mut pos) = read_varint(payload, 0)?;
    let header_len = usize::try_from(header_len).ok()?;
    if header_len == 0 || header_len > payload.len() {
        return None;
    }
    let mut body = header_len;
    let mut fields = Vec::new();
    while pos < header_len {
        let (serial, next) = read_varint(payload, pos)?;
        pos = next;
        match serial {
            0 => fields.push(Field::Null),
            1..=6 => {
                let width = match serial {
                    1 => 1,
                    2 => 2,
                    3 => 3,
                    4 => 4,
                    5 => 6,
                    6 => 8,
                    _ => unreachable!(),
                };
                let end = body.checked_add(width)?;
                if end > payload.len() {
                    return None;
                }
                let mut value = 0i64;
                for byte in &payload[body..end] {
                    value = (value << 8) | i64::from(*byte);
                }
                let bits = width * 8;
                if bits < 64 && value & (1i64 << (bits - 1)) != 0 {
                    value |= !0i64 << bits;
                }
                fields.push(Field::Integer(value));
                body = end;
            }
            8 => fields.push(Field::Integer(0)),
            9 => fields.push(Field::Integer(1)),
            12.. => {
                let length = usize::try_from((serial - 12) / 2).ok()?;
                let end = body.checked_add(length)?;
                if end > payload.len() {
                    return None;
                }
                if serial % 2 == 1 {
                    fields.push(Field::Text(std::str::from_utf8(&payload[body..end]).ok()?));
                } else {
                    fields.push(Field::Other);
                }
                body = end;
            }
            _ => return None,
        }
    }
    if pos != header_len {
        return None;
    }
    Some(fields)
}

/// Decode a SQLite page-size field, where `1` is the encoded form of 65536.
/// Shared by the WAL header and the database header so both agree on what a
/// page size is; anything outside the on-disk range that is not a power of two
/// is rejected rather than used as a stride over arbitrary offsets.
fn decode_page_size(raw: usize) -> Option<usize> {
    let page_size = if raw == 1 { 65_536 } else { raw };
    ((512..=65_536).contains(&page_size) && page_size.is_power_of_two()).then_some(page_size)
}

fn read_u16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn read_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *bytes.get(at)?,
        *bytes.get(at + 1)?,
        *bytes.get(at + 2)?,
        *bytes.get(at + 3)?,
    ]))
}

fn read_varint(bytes: &[u8], at: usize) -> Option<(u64, usize)> {
    let mut value = 0u64;
    for index in 0..9 {
        let byte = *bytes.get(at.checked_add(index)?)?;
        if index == 8 {
            return Some(((value << 8) | u64::from(byte), at + 9));
        }
        value = (value << 7) | u64::from(byte & 0x7f);
        if byte & 0x80 == 0 {
            return Some((value, at + index + 1));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE_SIZE: usize = 512;

    #[derive(Clone)]
    enum Value {
        Null,
        Text(String),
        Integer(i64),
    }

    fn varint(mut value: u64) -> Vec<u8> {
        let mut out = [0u8; 9];
        let mut pos = 8;
        out[pos] = (value & 0x7f) as u8;
        value >>= 7;
        while value != 0 {
            pos -= 1;
            out[pos] = ((value & 0x7f) as u8) | 0x80;
            value >>= 7;
        }
        out[pos..].to_vec()
    }

    fn record(values: Vec<Value>) -> Vec<u8> {
        let serials: Vec<u64> = values
            .iter()
            .map(|value| match value {
                Value::Null => 0,
                Value::Text(text) => 13 + 2 * text.len() as u64,
                Value::Integer(value) if (0..=127).contains(value) => {
                    if *value == 0 {
                        8
                    } else if *value == 1 {
                        9
                    } else {
                        1
                    }
                }
                Value::Integer(_) => 1,
            })
            .collect();
        let header_len = 1 + serials
            .iter()
            .map(|serial| varint(*serial).len())
            .sum::<usize>();
        let mut payload = varint(header_len as u64);
        for serial in serials {
            payload.extend(varint(serial));
        }
        for value in values {
            match value {
                Value::Null => {}
                Value::Text(text) => payload.extend(text.as_bytes()),
                Value::Integer(value) if value == 0 || value == 1 => {}
                Value::Integer(value) => payload.push(value as u8),
            }
        }
        payload
    }

    fn cell(rowid: u64, payload: Vec<u8>) -> Vec<u8> {
        let mut out = varint(payload.len() as u64);
        out.extend(varint(rowid));
        out.extend(payload);
        out
    }

    fn put_u16(bytes: &mut [u8], at: usize, value: usize) {
        bytes[at..at + 2].copy_from_slice(&(value as u16).to_be_bytes());
    }

    fn put_u32(bytes: &mut [u8], at: usize, value: usize) {
        bytes[at..at + 4].copy_from_slice(&(value as u32).to_be_bytes());
    }

    fn leaf(db: &mut [u8], page: usize, cells: Vec<Vec<u8>>) {
        let base = (page - 1) * PAGE_SIZE;
        let header = base + if page == 1 { 100 } else { 0 };
        db[header] = 0x0d;
        put_u16(db, header + 3, cells.len());
        let mut cursor = base + PAGE_SIZE;
        let mut pointers = Vec::new();
        for cell in cells {
            cursor -= cell.len();
            db[cursor..cursor + cell.len()].copy_from_slice(&cell);
            pointers.push(cursor - base);
        }
        put_u16(db, header + 5, cursor - base);
        for (index, pointer) in pointers.into_iter().enumerate() {
            put_u16(db, header + 8 + index * 2, pointer);
        }
    }

    fn empty_db(pages: usize) -> Vec<u8> {
        let mut db = vec![0; pages * PAGE_SIZE];
        db[..16].copy_from_slice(b"SQLite format 3\0");
        db[16..18].copy_from_slice(&(PAGE_SIZE as u16).to_be_bytes());
        db[18] = 1;
        db[19] = 1;
        db[44..48].copy_from_slice(&1u32.to_be_bytes());
        db
    }

    fn make_db(rows: &[(u64, &str)]) -> Vec<u8> {
        let mut db = empty_db(2);
        let schema = record(vec![
            Value::Text("table".into()),
            Value::Text("model_usage".into()),
            Value::Text("model_usage".into()),
            Value::Integer(2),
            Value::Text("x".into()),
        ]);
        leaf(&mut db, 1, vec![cell(1, schema)]);
        let model_rows = rows
            .iter()
            .map(|(timestamp, key)| {
                cell(
                    *timestamp,
                    record(vec![
                        Value::Text((*key).into()),
                        Value::Integer(*timestamp as i64),
                    ]),
                )
            })
            .collect();
        leaf(&mut db, 2, model_rows);
        db
    }

    fn wal_for_page(page: usize, image: &[u8]) -> Vec<u8> {
        let mut wal = vec![0; 32];
        wal[0..4].copy_from_slice(&0x377f0682u32.to_be_bytes());
        wal[4..8].copy_from_slice(&3007000u32.to_be_bytes());
        wal[8..12].copy_from_slice(&(PAGE_SIZE as u32).to_be_bytes());
        wal[16..20].copy_from_slice(&1u32.to_be_bytes());
        wal[20..24].copy_from_slice(&2u32.to_be_bytes());
        wal.extend((page as u32).to_be_bytes());
        wal.extend(2u32.to_be_bytes());
        wal.extend(1u32.to_be_bytes());
        wal.extend(2u32.to_be_bytes());
        wal.extend([0u8; 8]);
        wal.extend(image);
        wal
    }

    #[test]
    fn orders_rows_by_usage_timestamp() {
        let db = make_db(&[(1, "old/model"), (9, "new/model"), (5, "middle/model")]);
        assert_eq!(read_usage(&db), ["new/model", "middle/model", "old/model"]);
    }

    #[test]
    fn empty_table_is_empty() {
        assert!(read_usage(&make_db(&[])).is_empty());
    }

    /// A fresh omp 19.4.1 store: `salt` precedes `disabled_cause`.
    const FRESH_DDL: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, salt TEXT DEFAULT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT DEFAULT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))";
    /// A store from before `salt` existed that omp then upgraded: ALTER TABLE
    /// appends the column, so it comes last and older rows are one field short.
    const MIGRATED_DDL: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT DEFAULT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()), salt TEXT DEFAULT NULL)";
    /// The same table before `salt` was ever added.
    const PRE_SALT_DDL: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT DEFAULT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))";
    /// The oldest layout: a `disabled` flag instead of a cause.
    const V0_DDL: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER)";

    fn text(value: &str) -> Value {
        Value::Text(value.into())
    }

    fn opt(value: Option<&str>) -> Value {
        value.map_or(Value::Null, text)
    }

    /// id, provider, type, data, salt, disabled_cause, identity_key, created, updated.
    fn fresh_row(provider: &str, salt: Option<&str>, cause: Option<&str>) -> Vec<Value> {
        let data = if salt.is_some() { "c2VhbGVk" } else { "{}" };
        vec![
            Value::Null,
            text(provider),
            text("oauth"),
            text(data),
            opt(salt),
            opt(cause),
            Value::Null,
            Value::Integer(5),
            Value::Integer(5),
        ]
    }

    /// id, provider, type, data, disabled_cause, identity_key, created, updated.
    fn pre_salt_row(provider: &str, cause: Option<&str>) -> Vec<Value> {
        vec![
            Value::Null,
            text(provider),
            text("oauth"),
            text("{}"),
            opt(cause),
            Value::Null,
            Value::Integer(5),
            Value::Integer(5),
        ]
    }

    /// Page 1 holds the schema row, page 2 the table rows, and pages 3.. the
    /// overflow chains of any row too long to sit in its leaf page.
    fn auth_db(sql: &str, rows: Vec<Vec<Value>>) -> Vec<u8> {
        let max_local = PAGE_SIZE - 35;
        let min_local = (PAGE_SIZE - 12) * 32 / 255 - 23;
        let spill = PAGE_SIZE - 4;
        let mut chains: Vec<Vec<u8>> = Vec::new();
        let mut cells = Vec::new();
        for (index, row) in rows.into_iter().enumerate() {
            let rowid = index as u64 + 1;
            let payload = record(row);
            if payload.len() <= max_local {
                cells.push(cell(rowid, payload));
                continue;
            }
            let mut local = min_local + (payload.len() - min_local) % spill;
            if local > max_local {
                local = min_local;
            }
            let first_page = 3 + chains.len();
            let tail = &payload[local..];
            let count = tail.len().div_ceil(spill);
            let mut bytes = varint(payload.len() as u64);
            bytes.extend(varint(rowid));
            bytes.extend(&payload[..local]);
            bytes.extend((first_page as u32).to_be_bytes());
            for (n, chunk) in tail.chunks(spill).enumerate() {
                let next = if n + 1 < count { first_page + n + 1 } else { 0 };
                let mut page = (next as u32).to_be_bytes().to_vec();
                page.extend(chunk);
                chains.push(page);
            }
            cells.push(bytes);
        }
        let mut db = empty_db(2 + chains.len());
        let schema = record(vec![
            text("table"),
            text("auth_credentials"),
            text("auth_credentials"),
            Value::Integer(2),
            text(sql),
        ]);
        leaf(&mut db, 1, vec![cell(1, schema)]);
        leaf(&mut db, 2, cells);
        for (n, page) in chains.iter().enumerate() {
            let at = (2 + n) * PAGE_SIZE;
            db[at..at + page.len()].copy_from_slice(page);
        }
        db
    }

    #[test]
    fn fresh_layout_reads_disabled_cause_not_salt() {
        let db = auth_db(
            FRESH_DDL,
            vec![
                // Active, sealed: a non-NULL salt must not read as disabled.
                fresh_row("anthropic", Some("salt"), None),
                // Active, plain.
                fresh_row("openai", None, None),
                // Disabled, plain: a NULL salt must not read as enabled.
                fresh_row("plain-off", None, Some("expired")),
                // Disabled, sealed.
                fresh_row("sealed-off", Some("salt"), Some("revoked")),
                // Only disabled credentials, one of each kind.
                fresh_row("xai", None, Some("expired")),
                fresh_row("xai", Some("salt"), Some("revoked")),
                // One disabled and one live credential: signed in.
                fresh_row("github", None, Some("expired")),
                fresh_row("github", Some("salt"), None),
            ],
        );
        assert_eq!(
            read_signed_in(&db).unwrap(),
            ["anthropic", "github", "openai"]
        );
    }

    #[test]
    fn migrated_layout_with_trailing_salt_and_short_rows() {
        let long = |provider: &str, cause: Option<&str>| {
            let mut row = pre_salt_row(provider, cause);
            row.push(text("salt"));
            row
        };
        let db = auth_db(
            MIGRATED_DDL,
            vec![
                // Written before the column was added: eight fields, no salt.
                pre_salt_row("anthropic", None),
                pre_salt_row("old-off", Some("expired")),
                pre_salt_row("xai", Some("expired")),
                // Written after: sealed, active and disabled.
                long("openai", None),
                long("sealed-off", Some("revoked")),
                long("xai", Some("revoked")),
            ],
        );
        assert_eq!(read_signed_in(&db).unwrap(), ["anthropic", "openai"]);
    }

    #[test]
    fn pre_salt_layout_reads_disabled_cause() {
        let db = auth_db(
            PRE_SALT_DDL,
            vec![
                pre_salt_row("anthropic", None),
                pre_salt_row("openai", Some("expired")),
                pre_salt_row("xai", Some("expired")),
                pre_salt_row("xai", Some("revoked")),
                pre_salt_row("github", None),
            ],
        );
        assert_eq!(read_signed_in(&db).unwrap(), ["anthropic", "github"]);
    }

    #[test]
    fn legacy_disabled_flag_layout() {
        let row = |provider: &str, disabled: Value| {
            vec![
                Value::Null,
                text(provider),
                text("api_key"),
                text("{}"),
                disabled,
                Value::Integer(5),
                Value::Integer(5),
            ]
        };
        let db = auth_db(
            V0_DDL,
            vec![
                row("on", Value::Integer(0)),
                row("unset", Value::Null),
                row("off", Value::Integer(1)),
            ],
        );
        assert_eq!(read_signed_in(&db).unwrap(), ["on", "unset"]);
    }

    #[test]
    fn disabled_marker_after_a_spilled_credential_is_still_read() {
        let big = "A".repeat(1200);
        let sealed = |provider: &str, cause: Option<&str>| {
            let mut row = fresh_row(provider, Some("salt"), cause);
            row[3] = Value::Text(big.clone());
            row
        };
        let db = auth_db(
            FRESH_DDL,
            vec![sealed("live", None), sealed("dead", Some("expired"))],
        );
        assert!(
            db.len() > 4 * PAGE_SIZE,
            "rows must spill onto overflow pages"
        );
        assert_eq!(read_signed_in(&db).unwrap(), ["live"]);

        // A chain cut short drops its row instead of guessing at it.
        let mut cut = db.clone();
        cut[2 * PAGE_SIZE..2 * PAGE_SIZE + 4].copy_from_slice(&0u32.to_be_bytes());
        assert!(read_signed_in(&cut).unwrap().is_empty());
    }

    #[test]
    fn unusable_credential_schema_reads_as_no_providers() {
        let row = || vec![Value::Null, text("anthropic"), text("oauth")];
        // No `provider` column, unparsable schema text, and no table at all.
        let no_provider = auth_db(
            "CREATE TABLE auth_credentials (id INTEGER, name TEXT)",
            vec![row()],
        );
        assert!(read_signed_in(&no_provider).is_none());
        assert!(read_signed_in(&auth_db("x", vec![row()])).is_none());
        assert!(read_signed_in(&make_db(&[(1, "a/b")])).is_none());
    }

    #[test]
    fn column_names_follow_declaration_order_and_skip_constraints() {
        assert_eq!(
            column_names(FRESH_DDL).unwrap(),
            [
                "id",
                "provider",
                "credential_type",
                "data",
                "salt",
                "disabled_cause",
                "identity_key",
                "created_at",
                "updated_at"
            ]
        );
        // Quoted and bracketed names, comments holding commas, nested
        // parentheses and string literals, and table constraints.
        let sql = "CREATE TABLE \"auth_credentials\" (\n  \"id\" INTEGER, -- primary, key\n [provider] TEXT CHECK (provider IN ('a,b', 'c')), `disabled_cause` TEXT DEFAULT NULL, \"we\"\"ird\" TEXT, /* x, y */ data TEXT, PRIMARY KEY (id, provider), UNIQUE (data), CONSTRAINT k CHECK (id > 0))";
        assert_eq!(
            column_names(sql).unwrap(),
            ["id", "provider", "disabled_cause", "we\"ird", "data"]
        );
        assert!(column_names("x").is_none());
        assert!(column_names("CREATE TABLE t (a, b").is_none());
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omp-pulse-model-usage-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn native_database_wins_and_custom_sessions_root_is_the_fallback() {
        let dir = scratch("resolution");
        let native = dir.join("agent").join("agent.db");
        let beside = dir.join("share").join("omp").join("agent.db");
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::create_dir_all(beside.parent().unwrap()).unwrap();
        let sessions_root = beside.parent().unwrap().join("sessions");
        std::fs::write(
            &native,
            auth_db(FRESH_DDL, vec![fresh_row("anthropic", Some("salt"), None)]),
        )
        .unwrap();
        std::fs::write(
            &beside,
            auth_db(PRE_SALT_DDL, vec![pre_salt_row("openai", None)]),
        )
        .unwrap();

        let both = candidates_from(Some(native.clone()), &sessions_root);
        assert_eq!(both, [native.clone(), beside.clone()]);
        // The stale copy beside the sessions root never shadows the live one.
        assert_eq!(signed_in_providers(&both), ["anthropic"]);

        // Without a native database the custom sessions root's sibling is read.
        let missing = dir.join("missing").join("agent.db");
        let fallback = candidates_from(Some(missing), &sessions_root);
        assert_eq!(signed_in_providers(&fallback), ["openai"]);
        assert_eq!(
            signed_in_providers(&candidates_from(None, &sessions_root)),
            ["openai"]
        );

        // The same file is not listed twice.
        assert_eq!(candidates_from(Some(beside), &sessions_root).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_leaf_payload_is_skipped_without_panicking() {
        let mut db = make_db(&[]);
        let header = PAGE_SIZE;
        db[header] = 0x0d;
        put_u16(&mut db, header + 3, 1);
        let cell_start = header + PAGE_SIZE - 14;
        put_u16(&mut db, header + 8, PAGE_SIZE - 14);
        // Payload length 500 exceeds the 477-byte local leaf threshold. The
        // fixture intentionally omits the overflow page: the reader must
        // reject it safely rather than indexing beyond the page.
        db[cell_start..cell_start + 3].copy_from_slice(&[0x83, 0x74, 1]);
        assert!(read_usage(&db).is_empty());
    }

    #[test]
    fn truncated_final_page_yields_nothing_without_panicking() {
        // The model picker reads a file omp is actively writing, so the last
        // page can be a partial write. A page that does not lie WHOLE inside
        // the file is not walked at all: its cell pointers would address bytes
        // the file does not have, and the model list must degrade to no
        // history rather than to a row read off the end of the buffer.
        let mut db = make_db(&[(1, "old/model")]);
        assert_eq!(read_usage(&db), ["old/model"]);
        db.truncate(2 * PAGE_SIZE - 4);
        assert!(read_usage(&db).is_empty());
        // The schema page is intact, so the walk reaches the model page and
        // declines it: the empty result is the bound, not a lost root page.
        assert_eq!(db[100], 0x0d);
    }

    #[test]
    fn wal_commit_supersedes_base_and_incomplete_tail_is_ignored() {
        let mut db = make_db(&[(1, "old/model")]);
        let fresh = make_db(&[(99, "new/model")]);
        let mut wal = wal_for_page(2, &fresh[PAGE_SIZE..2 * PAGE_SIZE]);
        wal.extend([0u8; 20]);
        merge_wal(&mut db, &wal);
        assert_eq!(read_usage(&db), ["new/model"]);
    }

    #[test]
    fn corruption_and_missing_schema_are_empty() {
        let mut truncated = empty_db(1);
        truncated.truncate(80);
        assert!(read_usage(&truncated).is_empty());
        assert!(read_usage(&[]).is_empty());
        assert!(read_usage(&[0; 100]).is_empty());
        let mut bad_page_size = empty_db(1);
        bad_page_size[16..18].copy_from_slice(&513u16.to_be_bytes());
        assert!(read_usage(&bad_page_size).is_empty());
        let mut missing_schema = empty_db(2);
        leaf(
            &mut missing_schema,
            1,
            vec![cell(
                1,
                record(vec![
                    Value::Text("table".into()),
                    Value::Text("other".into()),
                    Value::Text("other".into()),
                    Value::Integer(2),
                    Value::Text("x".into()),
                ]),
            )],
        );
        assert!(read_usage(&missing_schema).is_empty());
    }

    #[test]
    fn btree_cycle_and_excessive_depth_are_empty() {
        let mut cycle = empty_db(1);
        let header = 100;
        cycle[header] = 0x05;
        put_u32(&mut cycle, header + 8, 1);
        assert!(read_usage(&cycle).is_empty());

        let mut deep = empty_db(34);
        for page in 1..=34 {
            let header = (page - 1) * PAGE_SIZE + if page == 1 { 100 } else { 0 };
            deep[header] = 0x05;
            if page < 34 {
                put_u32(&mut deep, header + 8, page + 1);
            }
        }
        assert!(read_usage(&deep).is_empty());
    }
}
