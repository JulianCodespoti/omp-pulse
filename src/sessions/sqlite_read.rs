//! Read-only SQLite table b-trees for omp's on-disk indexes. No SQL engine,
//! lock, writes, or FTS decoding. Visitors only see records that fit on their
//! leaf page; overflowing payloads are outside this reader's scope.

use std::{
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
};

const MAX_BTREE_DEPTH: usize = 32;
const MAX_SCHEMA_ROWS: usize = 1_024;

#[derive(Debug)]
pub(crate) enum Field<'a> {
    Text(&'a str),
    Integer(i64),
    Other,
}

pub(crate) struct Database<R> {
    source: R,
    page: Vec<u8>,
    usable: usize,
    remaining_bytes: u64,
}

impl<R: Read + Seek> Database<R> {
    pub(crate) fn open(mut source: R, max_bytes: u64) -> Option<Self> {
        let mut header = [0u8; 100];
        let remaining_bytes = max_bytes.checked_sub(header.len() as u64)?;
        source.read_exact(&mut header).ok()?;
        if &header[..16] != b"SQLite format 3\0" {
            return None;
        }
        let page_size = decode_page_size(usize::from(read_u16(&header, 16)?))?;
        let usable = page_size - usize::from(header[20]);
        Some(Self {
            source,
            page: vec![0; page_size],
            usable,
            remaining_bytes,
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
                return false;
            }
            true
        });
        if let Some(root) = root {
            self.walk(root, newest_first, max_rows, visit);
        }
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
                        let Some((rowid, payload)) = read_u16(page, header + 8 + index * 2)
                            .and_then(|cell| read_leaf_cell(page, usize::from(cell)))
                        else {
                            continue;
                        };
                        fields.clear();
                        if decode_record(payload, &mut fields).is_some() && !visit(rowid, &fields) {
                            return;
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn read_leaf_cell(page: &[u8], at: usize) -> Option<(u64, &[u8])> {
    let (payload_len, after_len) = read_varint(page, at)?;
    let (rowid, after_rowid) = read_varint(page, after_len)?;
    let payload_len = usize::try_from(payload_len).ok()?;
    // Table leaves store a page-dependent prefix of overflowing records. Do
    // not mistake its overflow pointer or surrounding cells for text.
    if payload_len > page.len().checked_sub(35)? {
        return None;
    }
    let payload = page.get(after_rowid..after_rowid.checked_add(payload_len)?)?;
    Some((rowid, payload))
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
            0 => fields.push(Field::Other),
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
