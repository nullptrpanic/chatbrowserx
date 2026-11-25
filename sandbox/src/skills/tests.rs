use super::*;
use std::os::unix::fs::symlink;
use tempfile::tempdir;

fn write_skill(directory: &Path, header: &str, body: &str) -> PathBuf {
    fs::create_dir_all(directory).unwrap();
    let path = directory.join("SKILL.md");
    fs::write(&path, format!("---\r\n{header}\r\n---\r\n{body}")).unwrap();
    path
}

#[test]
fn returns_only_yaml_metadata_and_prefers_the_first_root() {
    let home = tempdir().unwrap();
    let codex = home.path().join(".codex/skills");
    let agents = home.path().join(".agents/skills");
    let description = "文".repeat(1024);
    let pdf = write_skill(
        &codex.join("nested/pdf"),
        "name: pdf # identifier\ndescription: >-\n  读取 PDF\n  中的文字和表格。\nmetadata:\n  owner: demo",
        &"body only ".repeat(30_000),
    );
    write_skill(
        &agents.join("pdf"),
        "name: pdf\ndescription: other copy",
        "",
    );
    write_skill(
        &agents.join("alpha"),
        "name: alpha\ndescription: 'quoted: value' # comment",
        "",
    );
    write_skill(
        &agents.join("long"),
        &format!("name: long\ndescription: {description}"),
        "",
    );
    let catalog = scan(home.path()).unwrap();
    assert!(!catalog.truncated);
    assert_eq!(
        catalog
            .entries
            .iter()
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "long", "pdf"]
    );
    assert_eq!(catalog.entries[0].description, "quoted: value");
    assert_eq!(catalog.entries[1].description, description);
    assert_eq!(catalog.entries[2].description, "读取 PDF 中的文字和表格。");
    assert_eq!(catalog.entries[2].path, pdf);
}

#[test]
fn skips_invalid_headers_and_names_without_losing_other_skills() {
    let home = tempdir().unwrap();
    let root = home.path().join(".agents/skills");
    assert!(scan(home.path()).unwrap().entries.is_empty());
    for header in [
        "name: Bad\ndescription: uppercase".to_owned(),
        "name: bad\ndescription: [unclosed".to_owned(),
        "name: other\ndescription: mismatch".to_owned(),
        "name: bad\ndescription: 42".to_owned(),
        "name: bad\ndescription: a\ndescription: duplicate".to_owned(),
        "name: bad\nsource: &text aliased\ndescription: *text".to_owned(),
        format!("name: bad\ndescription: {}", "文".repeat(1025)),
        format!(
            "name: bad\ndescription: {}",
            "x".repeat(MAX_FRONTMATTER_BYTES as usize)
        ),
    ] {
        write_skill(&root.join("bad"), &header, "");
        assert!(
            scan(home.path()).unwrap().entries.is_empty(),
            "accepted an invalid header"
        );
    }
    let long_name = "a".repeat(65);
    write_skill(
        &root.join(&long_name),
        &format!("name: {long_name}\ndescription: overlong"),
        "",
    );
    write_skill(&root.join("valid"), "name: valid\ndescription: valid", "");
    let catalog = scan(home.path()).unwrap();
    assert!(!catalog.truncated);
    assert_eq!(catalog.entries.len(), 1);
    assert_eq!(catalog.entries[0].name, "valid");
}

#[test]
fn keeps_logical_symlink_paths_and_skips_loops_and_broken_links() {
    let home = tempdir().unwrap();
    let root = home.path().join(".agents/skills");
    fs::create_dir_all(&root).unwrap();
    let target = home.path().join("installed");
    write_skill(&target, "name: pdf\ndescription: linked", "");
    symlink(&target, root.join("pdf")).unwrap();
    symlink(&root, target.join("loop")).unwrap();
    symlink(home.path().join("missing"), root.join("broken")).unwrap();
    let catalog = scan(home.path()).unwrap();
    assert!(!catalog.truncated);
    assert_eq!(catalog.entries.len(), 1);
    assert_eq!(catalog.entries[0].path, root.join("pdf/SKILL.md"));
}

#[test]
fn reports_truncation_at_the_entry_and_metadata_limits() {
    for (count, length, expected) in [(MAX_ENTRIES + 1, 1, Some(MAX_ENTRIES)), (60, 1000, None)] {
        let home = tempdir().unwrap();
        let root = home.path().join(".agents/skills");
        for index in 0..count {
            let name = format!("skill-{index:03}");
            write_skill(
                &root.join(&name),
                &format!("name: {name}\ndescription: {}", "x".repeat(length)),
                "",
            );
        }
        let catalog = scan(home.path()).unwrap();
        assert!(catalog.truncated);
        assert!(!catalog.entries.is_empty() && catalog.entries.len() < count);
        if let Some(expected) = expected {
            assert_eq!(catalog.entries.len(), expected);
        }
    }
}

#[test]
fn invalid_and_duplicate_skills_do_not_exhaust_metadata_budget() {
    let home = tempdir().unwrap();
    let codex = home.path().join(".codex/skills");
    let agents = home.path().join(".agents/skills");

    // 20 invalid skills with ~4 KB frontmatter (~80 KB total > 60 KB budget) must not hide valid skills.
    let filler = "x".repeat(4000);
    for index in 0..20 {
        write_skill(
            &codex.join(format!("aaa-invalid-{index:02}")),
            &format!("name: mismatch\ndescription: valid\nextra: {filler}"),
            "",
        );
    }
    // Primary valid skill + duplicate in second root with large description.
    write_skill(
        &codex.join("dup-skill"),
        &format!("name: dup-skill\ndescription: {}", "d".repeat(500)),
        "",
    );
    write_skill(
        &agents.join("dup-skill"),
        &format!("name: dup-skill\ndescription: {}", "e".repeat(1000)),
        "",
    );
    write_skill(
        &agents.join("zzz-valid"),
        "name: zzz-valid\ndescription: still discovered",
        "",
    );

    let catalog = scan(home.path()).unwrap();
    assert!(!catalog.truncated);
    assert_eq!(
        catalog
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        ["dup-skill", "zzz-valid"]
    );
}
