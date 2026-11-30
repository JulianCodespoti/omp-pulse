//! Read omp's model usage index without taking a SQLite lock.
//!
//! The daemon deliberately does not depend on SQLite: the model picker only
//! needs two columns from one small table, so it reads the database file and
//! walks the ordinary SQLite table b-tree. A malformed, changing, missing, or
//! unsupported database is treated as no history; model browsing must never be
//! allowed to make omp unavailable.

use super::sqlite_read::{Database, Field, decode_page_size, read_u32};
use std::{
    collections::HashMap,
    fs::File,
    io::{Cursor, Read},
    path::Path,
};

const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024;

/// Return model keys in omp's most-recently-used order.
///
/// `sessions_root` is normally `<data root>/omp/sessions`, making its parent
/// the same `<data root>/omp` directory where omp stores `agent.db`. The file
/// is opened and read once, then closed before this function returns.
pub fn recent_model_keys(sessions_root: &Path) -> Vec<String> {
    load_db(sessions_root).map_or_else(Vec::new, |db| read_usage(&db))
}

/// Providers holding a usable stored credential (`auth_credentials` rows that
/// are not disabled), sorted and de-duplicated. Only the provider and
/// disabled-cause columns are decoded, never the credential itself.
pub fn signed_in_providers(sessions_root: &Path) -> Vec<String> {
    load_db(sessions_root).map_or_else(Vec::new, |db| read_signed_in(&db))
}

/// `agent.db` with its committed WAL frames merged in; `None` when it is
/// missing, empty or oversized.
fn load_db(sessions_root: &Path) -> Option<Vec<u8>> {
    let db_path = sessions_root.parent().map(|p| p.join("agent.db"))?;
    let metadata = std::fs::metadata(&db_path).ok()?;
    if metadata.len() == 0 || metadata.len() > MAX_DATABASE_BYTES {
        return None;
    }
    let mut file = File::open(&db_path).ok()?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut bytes).ok()?;
    drop(file);
    // omp uses WAL mode. Merge only complete frames through the last commit;
    // otherwise a raw main-file read can lag behind the terminal's latest
    // model selection while it is writing the usage index.
    if let Ok(wal_metadata) = std::fs::metadata(db_path.with_file_name("agent.db-wal"))
        && wal_metadata.len() <= MAX_DATABASE_BYTES
        && let Ok(mut wal_file) = File::open(db_path.with_file_name("agent.db-wal"))
    {
        let mut wal = Vec::with_capacity(wal_metadata.len() as usize);
        if wal_file.read_to_end(&mut wal).is_ok() {
            merge_wal(&mut bytes, &wal);
        }
    }
    Some(bytes)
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
    if db_pages == 0 || target_len < 100 || db_pages > 16_384 {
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
    let Some(mut db) = Database::open(Cursor::new(db), u64::MAX) else {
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

// shortcut: a credential row whose payload overflows its leaf page is skipped
// by the walker, so a very large stored credential reads as not signed in;
// upgrade by following overflow chains if that is ever observed.
fn read_signed_in(db: &[u8]) -> Vec<String> {
    let Some(mut db) = Database::open(Cursor::new(db), u64::MAX) else {
        return Vec::new();
    };
    let mut providers = std::collections::BTreeSet::new();
    // Columns: id (rowid alias, stored NULL), provider, credential_type, data,
    // disabled_cause. Rows written before that column existed are shorter and
    // count as enabled.
    db.visit_table("auth_credentials", false, usize::MAX, |_, fields| {
        if let Some(Field::Text(provider)) = fields.get(1)
            && !provider.is_empty()
            && !matches!(fields.get(4), Some(Field::Text(_)))
        {
            providers.insert((*provider).to_owned());
        }
        true
    });
    providers.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::sqlite_read::fixture::*;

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

    #[test]
    fn signed_in_providers_skip_disabled_and_deduplicate() {
        let mut db = empty_db(2);
        let schema = record(vec![
            Value::Text("table".into()),
            Value::Text("auth_credentials".into()),
            Value::Text("auth_credentials".into()),
            Value::Integer(2),
            Value::Text("x".into()),
        ]);
        leaf(&mut db, 1, vec![cell(1, schema)]);
        // id, provider, type, data, disabled_cause (Integer 0 stands in for NULL).
        let row = |id: u64, provider: &str, disabled: Value| {
            cell(
                id,
                record(vec![
                    Value::Integer(0),
                    Value::Text(provider.into()),
                    Value::Text("oauth".into()),
                    Value::Text("{}".into()),
                    disabled,
                ]),
            )
        };
        leaf(
            &mut db,
            2,
            vec![
                row(1, "openrouter", Value::Integer(0)),
                row(2, "anthropic", Value::Integer(0)),
                row(3, "anthropic", Value::Integer(0)),
                row(4, "xai", Value::Text("expired".into())),
            ],
        );
        assert_eq!(read_signed_in(&db), ["anthropic", "openrouter"]);
        assert!(read_signed_in(&make_db(&[(1, "a/b")])).is_empty());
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
