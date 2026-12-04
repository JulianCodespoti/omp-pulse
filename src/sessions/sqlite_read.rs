//! Read-only SQLite table b-trees for omp's on-disk indexes. No SQL engine,
//! lock, writes, or FTS decoding. Scan only the pages a caller needs; follow
//! oversized record chains only for callers that opt in with a byte limit.

use std::{
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
};

const MAX_BTREE_DEPTH: usize = 32;
const MAX_SCHEMA_ROWS: usize = 1_024;
const MIN_USABLE_PAGE_BYTES: usize = 480;

#[derive(Debug)]
pub(crate) enum Field<'a> {
    Text(&'a str),
    Integer(i64),
    Null,
    Other,
}

pub(crate) struct Database<R> {
    source: R,
    page: Vec<u8>,
    usable: usize,
    remaining_bytes: u64,
    max_record_bytes: usize,
}

impl<R: Read + Seek> Database<R> {
    pub(crate) fn open(source: R, max_bytes: u64) -> Option<Self> {
        Self::open_with_overflow(source, max_bytes, 0)
    }

    pub(super) fn open_with_overflow(
        mut source: R,
        max_bytes: u64,
        max_record_bytes: usize,
    ) -> Option<Self> {
        let mut header = [0u8; 100];
        let remaining_bytes = max_bytes.checked_sub(header.len() as u64)?;
        source.read_exact(&mut header).ok()?;
        if &header[..16] != b"SQLite format 3\0" {
            return None;
        }
        let page_size = decode_page_size(usize::from(read_u16(&header, 16)?))?;
        let usable = page_size - usize::from(header[20]);
        if usable < MIN_USABLE_PAGE_BYTES {
            return None;
        }
        Some(Self {
            source,
            page: vec![0; page_size],
            usable,
            remaining_bytes,
            max_record_bytes,
        })
    }

    /// Visit ordinary table records, optionally newest rowid first. The bound
    /// counts skipped/invalid cells too, and page reads share the byte budget
    /// with schema lookup and any later scans on this database handle.
    pub(crate) fn visit_table(
        &mut self,
        name: &str,
        newest_first: bool,
        max_rows: usize,
        visit: impl FnMut(u64, &[Field<'_>]) -> bool,
    ) {
        if let Some(root) = self.table_root(name, |_| {}) {
            self.walk(root, newest_first, max_rows, visit);
        }
    }

    /// Bind column indices from the table's own DDL before looking at rows.
    pub(super) fn visit_table_with_schema<T>(
        &mut self,
        name: &str,
        mut bind: impl FnMut(&str) -> Option<T>,
        mut visit: impl FnMut(&T, &[Field<'_>]),
    ) {
        let mut columns = None;
        let root = self.table_root(name, |sql| {
            columns = sql.and_then(&mut bind);
        });
        if let (Some(root), Some(columns)) = (root, columns) {
            self.walk(root, false, usize::MAX, |_, fields| {
                visit(&columns, fields);
                true
            });
        }
    }

    fn table_root(&mut self, name: &str, mut schema: impl FnMut(Option<&str>)) -> Option<u32> {
        let mut root = None;
        self.walk(1, false, MAX_SCHEMA_ROWS, |_, fields| {
            if let [
                Field::Text("table"),
                Field::Text(name_in_db),
                Field::Text(_),
                Field::Integer(page),
                ..,
            ] = fields
                && *name_in_db == name
                && let Ok(page) = u32::try_from(*page)
                && page > 0
            {
                root = Some(page);
                schema(match fields.get(4) {
                    Some(Field::Text(sql)) => Some(*sql),
                    _ => None,
                });
                return false;
            }
            true
        });
        root
    }

    fn walk(
        &mut self,
        root: u32,
        newest_first: bool,
        mut rows_left: usize,
        mut visit: impl FnMut(u64, &[Field<'_>]) -> bool,
    ) {
        let mut pending = vec![(root, 0)];
        let mut seen = HashSet::new();
        let mut overflow = Vec::new();
        let page_size = self.page.len() as u64;
        while let Some((number, depth)) = pending.pop() {
            if rows_left == 0 || self.remaining_bytes < page_size {
                return;
            }
            if number == 0 || depth > MAX_BTREE_DEPTH || !seen.insert(number) {
                continue;
            }
            self.remaining_bytes -= page_size;
            let at = u64::from(number - 1) * page_size;
            if self.source.seek(SeekFrom::Start(at)).is_err()
                || self.source.read_exact(&mut self.page).is_err()
            {
                continue;
            }
            let header = if number == 1 { 100 } else { 0 };
            let page = &self.page[..self.usable];
            let Some(count) = read_u16(page, header + 3).map(usize::from) else {
                continue;
            };
            match page.get(header) {
                Some(0x05) if header + 12 + count * 2 <= page.len() => {
                    let start = pending.len();
                    if let Some(rightmost) = read_u32(page, header + 8) {
                        pending.push((rightmost, depth + 1));
                    }
                    for index in (0..count).rev() {
                        if let Some(child) = read_u16(page, header + 12 + index * 2)
                            .and_then(|cell| read_u32(page, usize::from(cell)))
                        {
                            pending.push((child, depth + 1));
                        }
                    }
                    if newest_first {
                        pending[start..].reverse();
                    }
                }
                Some(0x0d) if header + 8 + count * 2 <= page.len() => {
                    let mut fields = Vec::new();
                    for i in 0..count.min(rows_left) {
                        let index = if newest_first { count - i - 1 } else { i };
                        rows_left -= 1;
                        let Some(cell) = read_u16(page, header + 8 + index * 2).and_then(|cell| {
                            read_leaf_cell(page, usize::from(cell), self.max_record_bytes)
                        }) else {
                            continue;
                        };
                        if let Some(first_page) = cell.overflow_page {
                            let Some(payload) = read_overflow(
                                &mut self.source,
                                &mut self.remaining_bytes,
                                page_size,
                                self.usable,
                                first_page,
                                cell,
                                &mut overflow,
                            ) else {
                                continue;
                            };
                            let mut fields = Vec::new();
                            if decode_record(payload, &mut fields).is_some()
                                && !visit(cell.rowid, &fields)
                            {
                                return;
                            }
                            continue;
                        }
                        fields.clear();
                        if decode_record(cell.local, &mut fields).is_some()
                            && !visit(cell.rowid, &fields)
                        {
                            return;
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

#[derive(Clone, Copy)]
struct LeafCell<'a> {
    rowid: u64,
    local: &'a [u8],
    payload_len: usize,
    overflow_page: Option<u32>,
}

fn read_leaf_cell(page: &[u8], at: usize, max_record_bytes: usize) -> Option<LeafCell<'_>> {
    let (payload_len, after_len) = read_varint(page, at)?;
    let (rowid, after_rowid) = read_varint(page, after_len)?;
    let payload_len = usize::try_from(payload_len).ok()?;
    let max_local = page.len() - 35;
    let mut local = payload_len;
    if payload_len > max_local {
        if payload_len > max_record_bytes {
            return None;
        }
        // SQLite table leaf payload distribution (usable bytes, not the
        // physical page size). The rest is a chain with 4-byte page pointers.
        let min_local = (page.len() - 12) * 32 / 255 - 23;
        local = min_local + (payload_len - min_local) % (page.len() - 4);
        if local > max_local {
            local = min_local;
        }
    }
    let end = after_rowid.checked_add(local)?;
    let local_payload = page.get(after_rowid..end)?;
    Some(LeafCell {
        rowid,
        local: local_payload,
        payload_len,
        overflow_page: if local < payload_len {
            Some(read_u32(page, end)?)
        } else {
            None
        },
    })
}

/// Reuse a buffer only for records that spilled. A short, corrupt or cyclic
/// chain is not a record: the last page must have a zero next-page pointer.
fn read_overflow<'a>(
    source: &mut (impl Read + Seek),
    remaining_bytes: &mut u64,
    page_size: u64,
    usable: usize,
    mut next: u32,
    cell: LeafCell<'_>,
    out: &'a mut Vec<u8>,
) -> Option<&'a [u8]> {
    out.clear();
    out.extend_from_slice(cell.local);
    out.resize(cell.payload_len, 0);
    let mut used = cell.local.len();
    while used < cell.payload_len {
        if next <= 1 {
            return None;
        }
        *remaining_bytes = remaining_bytes.checked_sub(page_size)?;
        let start = u64::from(next - 1) * page_size;
        source.seek(SeekFrom::Start(start)).ok()?;
        let mut pointer = [0; 4];
        source.read_exact(&mut pointer).ok()?;
        let end = (used + usable - 4).min(cell.payload_len);
        source.read_exact(&mut out[used..end]).ok()?;
        if end - used + 4 < page_size as usize {
            // A usable fragment of a torn overflow page is still not a page.
            source.seek(SeekFrom::Start(start + page_size - 1)).ok()?;
            source.read_exact(&mut [0]).ok()?;
        }
        used = end;
        next = u32::from_be_bytes(pointer);
    }
    (next == 0).then_some(out.as_slice())
}

/// Decode one record's columns, borrowing text from the leaf page. The header
/// and body advance together; only the visitor's retained text is copied.
fn decode_record<'a>(payload: &'a [u8], fields: &mut Vec<Field<'a>>) -> Option<()> {
    let (header_len, mut pos) = read_varint(payload, 0)?;
    let header_len = usize::try_from(header_len).ok()?;
    let header = payload.get(..header_len)?;
    if pos > header_len {
        return None;
    }
    let mut body = header_len;
    while pos < header_len {
        let (serial, next) = read_varint(header, pos)?;
        pos = next;
        match serial {
            0 => fields.push(Field::Null),
            1..=6 => {
                let width = [1, 2, 3, 4, 6, 8][serial as usize - 1];
                let end = body.checked_add(width)?;
                let mut value = 0i64;
                for byte in payload.get(body..end)? {
                    value = (value << 8) | i64::from(*byte);
                }
                let bits = width * 8;
                if bits < 64 && value & (1i64 << (bits - 1)) != 0 {
                    value |= !0i64 << bits;
                }
                fields.push(Field::Integer(value));
                body = end;
            }
            7 => {
                body = body.checked_add(8)?;
                payload.get(..body)?;
                fields.push(Field::Other);
            }
            8 => fields.push(Field::Integer(0)),
            9 => fields.push(Field::Integer(1)),
            12.. => {
                let length = usize::try_from((serial - 12) / 2).ok()?;
                let end = body.checked_add(length)?;
                let bytes = payload.get(body..end)?;
                fields.push(if serial % 2 == 1 {
                    Field::Text(std::str::from_utf8(bytes).ok()?)
                } else {
                    Field::Other
                });
                body = end;
            }
            _ => return None,
        }
    }
    Some(())
}

/// `1` encodes 65536. Both the WAL and the main database must use the same
/// valid SQLite page size before WAL frames can replace any main-file pages.
pub(super) fn decode_page_size(raw: usize) -> Option<usize> {
    let page_size = if raw == 1 { 65_536 } else { raw };
    ((512..=65_536).contains(&page_size) && page_size.is_power_of_two()).then_some(page_size)
}

fn read_u16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

pub(super) fn read_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(
        bytes.get(at..at.checked_add(4)?)?.try_into().ok()?,
    ))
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
pub(crate) mod fixture {
    //! Small SQLite page images shared by the usage and archive-search tests.
    pub(crate) const PAGE_SIZE: usize = 512;

    #[derive(Clone)]
    pub(crate) enum Value {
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

    pub(crate) fn record(values: Vec<Value>) -> Vec<u8> {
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

    pub(crate) fn cell(rowid: u64, payload: Vec<u8>) -> Vec<u8> {
        let mut out = varint(payload.len() as u64);
        out.extend(varint(rowid));
        out.extend(payload);
        out
    }

    pub(crate) fn put_u16(bytes: &mut [u8], at: usize, value: usize) {
        bytes[at..at + 2].copy_from_slice(&(value as u16).to_be_bytes());
    }

    pub(crate) fn put_u32(bytes: &mut [u8], at: usize, value: usize) {
        bytes[at..at + 4].copy_from_slice(&(value as u32).to_be_bytes());
    }

    pub(crate) fn leaf(db: &mut [u8], page: usize, cells: Vec<Vec<u8>>) {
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

    pub(crate) fn empty_db(pages: usize) -> Vec<u8> {
        let mut db = vec![0; pages * PAGE_SIZE];
        db[..16].copy_from_slice(b"SQLite format 3\0");
        db[16..18].copy_from_slice(&(PAGE_SIZE as u16).to_be_bytes());
        db[18] = 1;
        db[19] = 1;
        db[44..48].copy_from_slice(&1u32.to_be_bytes());
        db
    }
}
