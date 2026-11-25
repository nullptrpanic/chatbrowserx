use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const MAX_CANDIDATES: usize = 512;
const MAX_ENTRIES: usize = 256;
const MAX_FRONTMATTER_BYTES: u64 = 64 * 1024;
const MAX_METADATA_BYTES: usize = 60_000;
const MAX_DIRECTORY_ENTRIES: usize = 32_768;
const MAX_DIRECTORY_DEPTH: usize = 64;

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct SkillCatalog {
    entries: Vec<SkillEntry>,
    truncated: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct SkillEntry {
    name: String,
    description: String,
    path: PathBuf,
}

pub(crate) fn list() -> Result<SkillCatalog> {
    let home = std::env::var_os("HOME").context("missing sandbox HOME")?;
    scan(Path::new(&home))
}

fn scan(home: &Path) -> Result<SkillCatalog> {
    ensure!(home.is_absolute(), "sandbox HOME must be absolute");
    let mut scan = Scan::default();
    for root in [".codex/skills", ".agents/skills"] {
        if !scan.truncated {
            scan.visit(&home.join(root), &mut Vec::new())?;
        }
    }
    Ok(SkillCatalog {
        truncated: scan.truncated || scan.skipped_directory || scan.entries.len() > MAX_ENTRIES,
        entries: scan.entries.into_values().take(MAX_ENTRIES).collect(),
    })
}

#[derive(Default)]
struct Scan {
    entries: BTreeMap<String, SkillEntry>,
    visited: usize,
    candidates: usize,
    metadata_bytes: usize,
    truncated: bool,
    skipped_directory: bool,
}

impl Scan {
    fn visit(&mut self, path: &Path, ancestors: &mut Vec<(u64, u64)>) -> io::Result<()> {
        match self.scan_path(path, ancestors) {
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                self.skipped_directory = true;
                Ok(())
            }
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(libc::ELOOP) =>
            {
                Ok(())
            }
            result => result,
        }
    }

    fn scan_path(&mut self, path: &Path, ancestors: &mut Vec<(u64, u64)>) -> io::Result<()> {
        let metadata = fs::metadata(path)?;
        if !metadata.is_dir() {
            if metadata.is_file() && path.file_name() == Some(OsStr::new("SKILL.md")) {
                self.read_skill(path)?;
            }
            return Ok(());
        }
        // Keep symlink paths usable by sandbox.read, including links shared by both roots.
        let identity = (metadata.dev(), metadata.ino());
        if ancestors.contains(&identity) {
            return Ok(());
        }
        if ancestors.len() == MAX_DIRECTORY_DEPTH {
            self.skipped_directory = true;
            return Ok(());
        }
        let mut children = Vec::new();
        for child in fs::read_dir(path)? {
            if self.visited == MAX_DIRECTORY_ENTRIES {
                self.skipped_directory = true;
                break;
            }
            self.visited += 1;
            let child = match child {
                Ok(child) => child,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    self.skipped_directory = true;
                    continue;
                }
            };
            let kind = match child.file_type() {
                Ok(kind) => kind,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    self.skipped_directory = true;
                    continue;
                }
            };
            if kind.is_dir() || kind.is_symlink() || child.file_name() == "SKILL.md" {
                children.push(child.path());
            }
        }
        children.sort_unstable();
        ancestors.push(identity);
        for child in children {
            if self.truncated {
                break;
            }
            self.visit(&child, ancestors)?;
        }
        ancestors.pop();
        Ok(())
    }

    fn read_skill(&mut self, path: &Path) -> io::Result<()> {
        if self.candidates == MAX_CANDIDATES {
            self.truncated = true;
            return Ok(());
        }
        self.candidates += 1;
        let Some(path_str) = path.to_str().filter(|p| p.encode_utf16().count() <= 4096) else {
            return Ok(());
        };
        let Some(header) = frontmatter(path)? else {
            return Ok(());
        };
        let Some(entry) = parse_entry(path, &header) else {
            return Ok(());
        };
        // Walk the preferred root first, then visit children in lexical order.
        if self.entries.contains_key(&entry.name) {
            return Ok(());
        }
        let entry_bytes = path_str.len() + entry.name.len() + entry.description.len() + 2;
        if self.metadata_bytes + entry_bytes > MAX_METADATA_BYTES {
            self.truncated = true;
            return Ok(());
        }
        self.metadata_bytes += entry_bytes;
        self.entries.insert(entry.name.clone(), entry);
        Ok(())
    }
}

fn frontmatter(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut reader = BufReader::new(file).take(MAX_FRONTMATTER_BYTES);
    let mut header = Vec::new();
    let mut start = 0;
    let mut opened = false;
    while reader.read_until(b'\n', &mut header)? > 0 {
        let line = &header[start..];
        if reader.limit() == 0 && !line.ends_with(b"\n") {
            break;
        }
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        if line.strip_suffix(b"\r").unwrap_or(line) == b"---" {
            if opened {
                header.truncate(start);
                return Ok(Some(header));
            }
            opened = true;
            header.clear();
        } else if !opened {
            break;
        }
        start = header.len();
    }
    Ok(None)
}

fn parse_entry(path: &Path, frontmatter: &[u8]) -> Option<SkillEntry> {
    let options = serde_saphyr::options! {
        budget: serde_saphyr::budget! { max_aliases: 0 },
    };
    let metadata: serde_json::Value =
        serde_saphyr::from_str_with_options(std::str::from_utf8(frontmatter).ok()?, options)
            .ok()?;
    let name = metadata.get("name")?.as_str()?.trim();
    if name.len() > 64
        || !name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
        || path.parent()?.file_name()?.to_str()? != name
    {
        return None;
    }
    let description = metadata
        .get("description")?
        .as_str()?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if description.is_empty() || description.chars().count() > 1024 {
        return None;
    }
    Some(SkillEntry {
        name: name.to_owned(),
        description,
        path: path.to_owned(),
    })
}

#[cfg(test)]
mod tests;
