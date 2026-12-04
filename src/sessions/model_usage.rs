//! Read omp's model and provider indexes without taking a SQLite lock.
//! Unavailable or unrecognizable files are indistinguishable from no history
//! or no signed-in providers. Credential contents never leave the reader.

use super::sqlite_read::{Database, Field, decode_page_size, read_u32};
use std::{
    collections::HashMap,
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 1024 * 1024;

/// Return model keys in omp's most-recently-used order.
pub fn recent_model_keys(sessions_root: &Path, native_root: Option<&Path>) -> Vec<String> {
    load_db(sessions_root, native_root).map_or_else(Vec::new, |db| read_usage(&db))
}

/// Providers holding a usable stored credential (`auth_credentials` rows that
/// are not disabled), sorted and de-duplicated. Auth layout is determined by
/// column names, not positions: encrypted credentials add a salt column.
pub fn signed_in_providers(sessions_root: &Path, native_root: Option<&Path>) -> Vec<String> {
    load_db(sessions_root, native_root).map_or_else(Vec::new, |db| read_signed_in(&db))
}

/// Read the native profile's database first. A database beside an explicitly
/// configured or legacy sessions root is only a fallback if the native file
/// is absent, never a substitute for its credentials when it cannot be read.
fn load_db(sessions_root: &Path, native_root: Option<&Path>) -> Option<Vec<u8>> {
    let native = native_root.and_then(Path::parent);
    let beside = sessions_root.parent().filter(|dir| Some(*dir) != native);
    let (db_path, size) = native.into_iter().chain(beside).find_map(|dir| {
        let path = dir.join("agent.db");
        let meta = path.metadata().ok().filter(|meta| meta.is_file())?;
        Some((path, meta.len()))
    })?;
    let mut bytes = read_capped(&db_path, size)?;
    if bytes.is_empty() {
        return None;
    }
    // omp uses WAL mode. Merge only complete frames through the last commit;
    // otherwise a raw main-file read can lag behind the terminal's latest
    // model selection while it is writing the usage index.
    let mut wal_path = db_path.into_os_string();
    wal_path.push("-wal");
    let wal_path = Path::new(&wal_path);
    if let Ok(meta) = wal_path.metadata()
        && meta.is_file()
        && let Some(wal) = read_capped(wal_path, meta.len())
    {
        merge_wal(&mut bytes, &wal);
    }
    Some(bytes)
}

fn read_capped(path: &Path, size: u64) -> Option<Vec<u8>> {
    if size > MAX_DATABASE_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(size as usize);
    File::open(path)
        .ok()?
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

fn read_usage(db: &[u8]) -> Vec<String> {
    let Some(mut db) =
        Database::open_with_overflow(Cursor::new(db), db.len() as u64 + 100, MAX_RECORD_BYTES)
    else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    db.visit_table("model_usage", false, usize::MAX, |_, fields| {
        if let [Field::Text(key), Field::Integer(last_used_at), ..] = fields
            && !key.is_empty()
        {
            rows.push((*last_used_at, (*key).to_owned()));
        }
        true
    });
    rows.sort_by(|(a_time, a_key), (b_time, b_key)| {
        b_time.cmp(a_time).then_with(|| a_key.cmp(b_key))
    });
    rows.into_iter().map(|(_, key)| key).collect()
}

enum DisabledColumn {
    Cause(usize),
    LegacyFlag(usize),
}

fn read_signed_in(db: &[u8]) -> Vec<String> {
    let Some(mut db) =
        Database::open_with_overflow(Cursor::new(db), db.len() as u64 + 100, MAX_RECORD_BYTES)
    else {
        return Vec::new();
    };
    let mut providers = std::collections::BTreeSet::new();
    db.visit_table_with_schema(
        "auth_credentials",
        credential_columns,
        |(provider, disabled), fields| {
            let Some(Field::Text(name)) = fields.get(*provider) else {
                return;
            };
            let down = match *disabled {
                // ALTER TABLE leaves existing records short; missing trailing
                // columns are NULL. Any non-NULL cause disables a credential.
                Some(DisabledColumn::Cause(at)) => {
                    !matches!(fields.get(at), None | Some(Field::Null))
                }
                Some(DisabledColumn::LegacyFlag(at)) => {
                    matches!(fields.get(at), Some(Field::Integer(1)))
                }
                None => false,
            };
            if !down && !name.is_empty() && !providers.contains(*name) {
                providers.insert((*name).to_owned());
            }
        },
    );
    providers.into_iter().collect()
}

/// Locate only the relevant columns in `CREATE TABLE` text. Quoted identifiers,
/// comments, default expressions and table constraints do not shift indices.
fn credential_columns(sql: &str) -> Option<(usize, Option<DisabledColumn>)> {
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] != b'(' {
        i = sql_unit_end(bytes, i);
    }
    if i == bytes.len() {
        return None;
    }
    let mut provider = None;
    let mut cause = None;
    let mut legacy = None;
    let mut at = 0;
    let mut column = |item| {
        if let Some(name) = column_name(item) {
            if name.eq_ignore_ascii_case("provider") {
                provider = Some(at);
            } else if name.eq_ignore_ascii_case("disabled_cause") {
                cause = Some(DisabledColumn::Cause(at));
            } else if name.eq_ignore_ascii_case("disabled") {
                legacy = Some(DisabledColumn::LegacyFlag(at));
            }
            at += 1;
        }
    };
    i += 1;
    let mut start = i;
    let mut depth = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => depth += 1,
            b')' if depth == 0 => {
                column(&sql[start..i]);
                return Some((provider?, cause.or(legacy)));
            }
            b')' => depth -= 1,
            b',' if depth == 0 => {
                column(&sql[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i = sql_unit_end(bytes, i);
    }
    None
}

fn column_name(mut item: &str) -> Option<&str> {
    loop {
        item = item.trim_start();
        if item.starts_with("--") || item.starts_with("/*") {
            item = &item[sql_unit_end(item.as_bytes(), 0)..];
        } else {
            break;
        }
    }
    let first = *item.as_bytes().first()?;
    if matches!(first, b'"' | b'`' | b'[' | b'\'') {
        let end = sql_unit_end(item.as_bytes(), 0);
        return item.get(1..end - 1);
    }
    let end = item
        .find(|ch: char| ch.is_ascii_whitespace() || matches!(ch, '(' | '/' | '-'))
        .unwrap_or(item.len());
    let name = &item[..end];
    (!name.is_empty()
        && !["constraint", "primary", "unique", "check", "foreign"]
            .iter()
            .any(|keyword| name.eq_ignore_ascii_case(keyword)))
    .then_some(name)
}

fn sql_unit_end(sql: &[u8], at: usize) -> usize {
    let end = match sql[at] {
        close @ (b'\'' | b'"' | b'`') => close,
        b'[' => b']',
        b'-' if sql.get(at + 1) == Some(&b'-') => {
            return sql[at + 2..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(sql.len(), |i| at + 3 + i);
        }
        b'/' if sql.get(at + 1) == Some(&b'*') => {
            return sql[at + 2..]
                .windows(2)
                .position(|w| w == b"*/")
                .map_or(sql.len(), |i| at + 4 + i);
        }
        _ => return at + 1,
    };
    let mut i = at + 1;
    while i < sql.len() {
        if sql[i] == end {
            if end == b']' || sql.get(i + 1) != Some(&end) {
                return i + 1;
            }
            i += 1;
        }
        i += 1;
    }
    sql.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::sqlite_read::fixture::*;

    fn make_db(rows: &[(u64, &str)]) -> Vec<u8> {
        table_db(
            "model_usage",
            "CREATE TABLE model_usage (model_key TEXT PRIMARY KEY, last_used_at INTEGER)",
            rows.iter()
                .map(|(timestamp, key)| vec![text(key), Value::Integer(*timestamp as i64)]),
        )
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
    fn a_long_model_key_remains_available_from_overflow_pages() {
        let model = format!("provider/{}", "x".repeat(1200));
        let db = make_db(&[(1, "provider/old"), (2, &model)]);
        assert_eq!(read_usage(&db), [model.as_str(), "provider/old"]);
    }

    #[test]
    fn empty_table_is_empty() {
        assert!(read_usage(&make_db(&[])).is_empty());
    }

    const FRESH: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, salt TEXT DEFAULT NULL, disabled_cause TEXT DEFAULT NULL, identity_key TEXT, created_at INTEGER DEFAULT (unixepoch()), updated_at INTEGER)";
    const MIGRATED: &str = "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, [provider] TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL CHECK (length(data) > 0), /* keep nulls, too */ `disabled_cause` TEXT, identity_key TEXT, created_at INTEGER, updated_at INTEGER, salt TEXT, UNIQUE (provider, identity_key))";

    fn auth_db(ddl: &str, rows: Vec<Vec<Value>>) -> Vec<u8> {
        table_db("auth_credentials", ddl, rows)
    }

    fn table_db(name: &str, ddl: &str, rows: impl IntoIterator<Item = Vec<Value>>) -> Vec<u8> {
        let max_local = PAGE_SIZE - 35;
        let min_local = (PAGE_SIZE - 12) * 32 / 255 - 23;
        let spill = PAGE_SIZE - 4;
        let mut overflow = Vec::new();
        let cells: Vec<_> = rows
            .into_iter()
            .enumerate()
            .map(|(index, values)| {
                let payload = record(values);
                let len = payload.len();
                if len <= max_local {
                    return cell(index as u64 + 1, payload);
                }
                let fit = min_local + (len - min_local) % spill;
                let local = if fit > max_local { min_local } else { fit };
                let first = 3 + overflow.len();
                let last = len.saturating_sub(local).div_ceil(spill) - 1;
                for (i, chunk) in payload[local..].chunks(spill).enumerate() {
                    let next = if i == last { 0 } else { first + i + 1 };
                    let mut data = (next as u32).to_be_bytes().to_vec();
                    data.extend_from_slice(chunk);
                    overflow.push(data);
                }
                let mut row = cell(index as u64 + 1, payload);
                row.truncate(row.len() - len + local);
                row.extend_from_slice(&(first as u32).to_be_bytes());
                row
            })
            .collect();
        let mut db = empty_db(2 + overflow.len());
        let schema = record(vec![
            text("table"),
            text(name),
            text(name),
            Value::Integer(2),
            text(ddl),
        ]);
        leaf(&mut db, 1, vec![cell(1, schema)]);
        leaf(&mut db, 2, cells);
        for (i, page) in overflow.iter().enumerate() {
            let at = (i + 2) * PAGE_SIZE;
            db[at..at + page.len()].copy_from_slice(page);
        }
        db
    }

    fn text(value: &str) -> Value {
        Value::Text(value.into())
    }

    fn credential(
        provider: &str,
        data: &str,
        fields: impl IntoIterator<Item = Value>,
    ) -> Vec<Value> {
        let mut row = vec![Value::Null, text(provider), text("oauth"), text(data)];
        row.extend(fields);
        row
    }

    #[test]
    fn fresh_encrypted_credentials_are_not_disabled_by_salt() {
        let db = auth_db(
            FRESH,
            vec![
                credential("anthropic", "c2VhbGVk", [text("salt"), Value::Null]),
                credential("anthropic", "{}", [Value::Null, text("expired")]),
                credential("openai", "{}", [Value::Null, Value::Null]),
                credential("old", "{}", [Value::Null, text("expired")]),
                credential("disabled-integer", "{}", [text("salt"), Value::Integer(0)]),
            ],
        );
        assert_eq!(read_signed_in(&db), ["anthropic", "openai"]);
        assert!(read_signed_in(&make_db(&[(1, "a/b")])).is_empty());
    }

    #[test]
    fn migrated_credentials_read_short_rows_and_legacy_disabled_flags() {
        let db = auth_db(
            MIGRATED,
            vec![
                credential("older", "{}", [Value::Null]),
                credential("old-off", "{}", [text("expired")]),
                credential(
                    "off",
                    "c2VhbGVk",
                    [
                        text("revoked"),
                        Value::Null,
                        Value::Null,
                        Value::Null,
                        text("salt"),
                    ],
                ),
                credential(
                    "newer",
                    "c2VhbGVk",
                    [
                        Value::Null,
                        Value::Null,
                        Value::Null,
                        Value::Null,
                        text("salt"),
                    ],
                ),
            ],
        );
        assert_eq!(read_signed_in(&db), ["newer", "older"]);
        let db = auth_db(
            "CREATE TABLE auth_credentials (id INTEGER, provider TEXT, credential_type TEXT, data TEXT, disabled INTEGER DEFAULT 0)",
            vec![
                credential("on", "{}", [Value::Integer(0)]),
                credential("off", "{}", [Value::Integer(1)]),
                credential("unset", "{}", []),
            ],
        );
        assert_eq!(read_signed_in(&db), ["on", "unset"]);
    }

    #[test]
    fn credential_overflow_reaches_a_cause_after_large_sealed_data() {
        let sealed = "A".repeat(1200);
        let mut db = auth_db(
            FRESH,
            vec![
                credential("live", &sealed, [text("salt"), Value::Null]),
                credential("dead", &sealed, [text("salt"), text("revoked")]),
            ],
        );
        assert_eq!(read_signed_in(&db), ["live"]);
        // Disconnect the first overflow page from the rest of that row.
        put_u32(&mut db, 2 * PAGE_SIZE, 0);
        assert!(read_signed_in(&db).is_empty());
    }

    #[test]
    fn native_profile_database_precedes_a_custom_sessions_sibling() {
        let tmp = crate::paths::testenv::scratch("native-agent-db");
        let native = tmp.join("native");
        let custom = tmp.join("custom");
        for (dir, model) in [(&native, "p/native"), (&custom, "p/custom")] {
            std::fs::create_dir(dir).unwrap();
            std::fs::write(dir.join("agent.db"), make_db(&[(1, model)])).unwrap();
        }
        let root = custom.join("sessions");
        let native_root = native.join("sessions");
        assert_eq!(recent_model_keys(&root, Some(&native_root)), ["p/native"]);
        std::fs::write(native.join("agent.db"), b"unreadable SQLite").unwrap();
        assert!(recent_model_keys(&root, Some(&native_root)).is_empty());
        std::fs::remove_file(native.join("agent.db")).unwrap();
        assert_eq!(recent_model_keys(&root, Some(&native_root)), ["p/custom"]);
        std::fs::remove_dir_all(tmp).unwrap();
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
