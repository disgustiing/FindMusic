#![windows_subsystem = "windows"]

use lofty::{file::{AudioFile, TaggedFileExt}, tag::Accessor};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use walkdir::WalkDir;

const EXTENSIONS: &[&str] = &[
    "mp3", "mp4", "m4a", "aac", "wav", "flac", "ogg", "opus", "wma", "webm", "mkv", "avi", "mov",
];

#[link(name = "kernel32")]
extern "system" {
    fn GetLogicalDrives() -> u32;
}

fn drive_letters() -> Vec<String> {
    let mask = unsafe { GetLogicalDrives() };
    (0..26)
        .filter(|index| mask & (1 << index) != 0)
        .map(|index| format!("{}:", (b'A' + index as u8) as char))
        .collect()
}

#[tauri::command]
fn list_drives() -> Vec<String> {
    drive_letters()
}

#[derive(Deserialize, Serialize)]
struct MediaFile {
    name: String,
    path: String,
    extension: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Classification {
    path: String,
    category: String,
    artist: Option<String>,
    title: Option<String>,
    album: Option<String>,
    duration_seconds: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct CachedClassification {
    size: u64,
    modified_ms: u64,
    folder_modified_ms: u64,
    result: Classification,
}

#[derive(Clone, Serialize)]
struct ClassificationProgress {
    processed: usize,
    total: usize,
    results: Vec<Classification>,
}

#[derive(Clone, Serialize)]
struct ScanProgress {
    drive: String,
    processed: u64,
    found: usize,
}

fn is_media(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| EXTENSIONS.iter().any(|ext| value.eq_ignore_ascii_case(ext)))
}

fn normalized_path(path: &Path) -> String {
    path.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn scan(app: tauri::AppHandle, excluded_drives: Vec<String>, excluded_folders: Vec<String>) -> Vec<MediaFile> {
    let mut files = Vec::new();
    let mut processed = 0_u64;
    let mut last_update = Instant::now();
    let excluded: Vec<(String, String)> = excluded_folders.iter()
        .map(|path| normalized_path(Path::new(path)))
        .filter(|path| !path.is_empty())
        .map(|path| (path.clone(), format!("{}\\", path)))
        .collect();
    for drive in drive_letters() {
        if excluded_drives.iter().any(|excluded| excluded.eq_ignore_ascii_case(&drive)) {
            continue;
        }
        let root = format!("{}\\", drive);
        let _ = app.emit("scan-progress", ScanProgress { drive: drive.clone(), processed, found: files.len() });
        let entries = WalkDir::new(&root).follow_links(false).into_iter().filter_entry(|entry| {
            if excluded.is_empty() { return true; }
            let path = normalized_path(entry.path());
            !excluded.iter().any(|(folder, prefix)| path == *folder || path.starts_with(prefix))
        });
        for entry in entries.filter_map(Result::ok) {
            if !entry.file_type().is_file() {
                continue;
            }
            processed += 1;
            if is_media(entry.path()) {
                let path = entry.path();
                files.push(MediaFile {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    path: path.to_string_lossy().into_owned(),
                    extension: path.extension().unwrap_or_default().to_string_lossy().to_lowercase(),
                });
            }
            if last_update.elapsed() >= Duration::from_millis(300) {
                let _ = app.emit("scan-progress", ScanProgress { drive: drive.clone(), processed, found: files.len() });
                last_update = Instant::now();
            }
        }
        let _ = app.emit("scan-progress", ScanProgress { drive, processed, found: files.len() });
    }
    files.sort_unstable_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files
}

#[tauri::command]
async fn scan_media(app: tauri::AppHandle, excluded_drives: Vec<String>, excluded_folders: Vec<String>) -> Result<Vec<MediaFile>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(app, excluded_drives, excluded_folders))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn prepare_media(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !path.is_file() || !is_media(&path) {
        return Err("Файл не найден или его формат не поддерживается".into());
    }
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|error| error.to_string())
}

fn image_score(track: &str, image: &str) -> u8 {
    fn compact(value: &str) -> String {
        value.chars().filter(|ch| ch.is_alphanumeric()).flat_map(char::to_lowercase).collect()
    }
    let track = compact(track);
    let image = compact(image);
    if track.is_empty() || image.is_empty() { return 0; }
    if track == image { return 100; }
    if image.len() >= 4 && track.contains(&image) { return 80; }
    if track.len() >= 4 && image.contains(&track) { return 70; }
    if ["cover", "folder", "front", "album", "artwork"].contains(&image.as_str()) { return 20; }
    0
}

fn classify_score(path: &str, artist: &Option<String>, title: &Option<String>, album: &Option<String>, duration: Option<u64>, cover: bool) -> i32 {
    let lower = path.replace('/', "\\").to_lowercase();
    let in_game = ["\\steamapps\\", "\\epic games\\", "\\gog games\\", "\\xboxgames\\", "\\games\\", "\\game\\"]
        .iter().any(|part| lower.contains(part))
        || ((lower.contains("\\torrent\\") || lower.contains("\\torrents\\"))
            && ["\\ost\\", "\\soundtrack\\", "\\sounds\\", "\\audio\\", "\\sfx\\"].iter().any(|part| lower.contains(part)));
    let has_artist = artist.as_ref().is_some_and(|value| !value.trim().is_empty() && value.to_lowercase() != "unknown artist");
    let has_title = title.as_ref().is_some_and(|value| !value.trim().is_empty());
    let mut score = 0;
    if in_game { score -= 12; }
    if lower.contains("\\music\\") || lower.contains("\\музыка\\") { score += 3; }
    if has_artist && has_title { score += 4; }
    else if has_artist { score += 2; }
    else if has_title { score += 1; }
    if album.as_ref().is_some_and(|value| !value.trim().is_empty()) { score += 1; }
    if let Some(seconds) = duration {
        if seconds >= 60 { score += 1; }
        else if seconds < 20 { score -= 3; }
        else { score -= 1; }
    }
    if cover { score += 2; }
    score
}

fn folder_has_cover(path: &Path, covers: &mut HashMap<PathBuf, Vec<String>>) -> bool {
    let Some(parent) = path.parent() else { return false; };
    let images = covers.entry(parent.to_path_buf()).or_insert_with(|| {
        std::fs::read_dir(parent).into_iter().flatten().flatten().filter_map(|entry| {
            let image = entry.path();
            let extension = image.extension()?.to_str()?;
            if !["jpg", "jpeg", "jfif", "png", "webp", "bmp", "gif", "avif"].iter().any(|ext| extension.eq_ignore_ascii_case(ext)) { return None; }
            image.file_stem()?.to_str().map(str::to_owned)
        }).collect()
    });
    let track = path.file_stem().and_then(|value| value.to_str()).unwrap_or_default();
    images.iter().any(|image| image_score(track, image) > 0)
}

fn classify_one(path: &Path, covers: &mut HashMap<PathBuf, Vec<String>>) -> Classification {
    let mut artist = None;
    let mut title = None;
    let mut album = None;
    let mut duration_seconds = None;
    if let Ok(file) = lofty::read_from_path(path) {
        duration_seconds = Some(file.properties().duration().as_secs());
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            artist = tag.artist().map(|value| value.into_owned());
            title = tag.title().map(|value| value.into_owned());
            album = tag.album().map(|value| value.into_owned());
        }
    }
    let cover = folder_has_cover(path, covers);
    let path_text = path.to_string_lossy().into_owned();
    let score = classify_score(&path_text, &artist, &title, &album, duration_seconds, cover);
    let category = if score >= 3 { "music" } else if score < 0 { "other" } else { "uncertain" };
    Classification { path: path_text, category: category.into(), artist, title, album, duration_seconds }
}

fn classify_all(app: tauri::AppHandle, paths: Vec<String>) -> Vec<Classification> {
    let cache_path = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("findmusic-metadata-cache.json")));
    let mut cache: HashMap<String, CachedClassification> = cache_path.as_ref()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let mut covers = HashMap::new();
    let mut folder_times: HashMap<PathBuf, u64> = HashMap::new();
    let mut results = Vec::with_capacity(paths.len());
    let mut batch = Vec::new();
    let mut last_update = Instant::now();
    for (index, path_text) in paths.iter().enumerate() {
        let path = Path::new(path_text);
        if !is_media(path) { continue; }
        let Ok(metadata) = std::fs::metadata(path) else { continue; };
        let modified_ms = metadata.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |duration| duration.as_millis() as u64);
        let folder_modified_ms = path.parent().map_or(0, |parent| *folder_times.entry(parent.to_path_buf()).or_insert_with(|| {
            std::fs::metadata(parent).ok().and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |duration| duration.as_millis() as u64)
        }));
        let result = match cache.get(path_text) {
            Some(entry) if entry.size == metadata.len() && entry.modified_ms == modified_ms && entry.folder_modified_ms == folder_modified_ms => entry.result.clone(),
            _ => {
                let result = classify_one(path, &mut covers);
                cache.insert(path_text.clone(), CachedClassification { size: metadata.len(), modified_ms, folder_modified_ms, result: result.clone() });
                result
            }
        };
        batch.push(result.clone());
        results.push(result);
        if batch.len() >= 25 || last_update.elapsed() >= Duration::from_millis(350) {
            let _ = app.emit("classification-progress", ClassificationProgress { processed: index + 1, total: paths.len(), results: std::mem::take(&mut batch) });
            last_update = Instant::now();
        }
    }
    let _ = app.emit("classification-progress", ClassificationProgress { processed: paths.len(), total: paths.len(), results: batch });
    if let Some(path) = cache_path {
        if let Ok(bytes) = serde_json::to_vec(&cache) { let _ = std::fs::write(path, bytes); }
    }
    results
}

#[tauri::command]
async fn classify_media(app: tauri::AppHandle, paths: Vec<String>) -> Result<Vec<Classification>, String> {
    tauri::async_runtime::spawn_blocking(move || classify_all(app, paths)).await.map_err(|error| error.to_string())
}

#[tauri::command]
fn prepare_cover(app: tauri::AppHandle, path: String) -> Result<Option<String>, String> {
    let track = PathBuf::from(path);
    if !track.is_file() || !is_media(&track) { return Err("Файл не найден".into()); }
    let Some(parent) = track.parent() else { return Ok(None); };
    let track_name = track.file_stem().and_then(|name| name.to_str()).unwrap_or_default();
    let Ok(entries) = std::fs::read_dir(parent) else { return Ok(None); };
    let mut best: Option<(u8, PathBuf)> = None;
    for entry in entries.flatten() {
        let image = entry.path();
        let Some(extension) = image.extension().and_then(|ext| ext.to_str()) else { continue; };
        if !["jpg", "jpeg", "jfif", "png", "webp", "bmp", "gif", "avif"].iter().any(|ext| extension.eq_ignore_ascii_case(ext)) { continue; }
        let name = image.file_stem().and_then(|name| name.to_str()).unwrap_or_default();
        let score = image_score(track_name, name);
        if score > best.as_ref().map_or(0, |(score, _)| *score) { best = Some((score, image)); }
    }
    let Some((_, image)) = best else { return Ok(None); };
    app.asset_protocol_scope().allow_file(&image).map_err(|error| error.to_string())?;
    Ok(Some(image.to_string_lossy().into_owned()))
}

#[tauri::command]
fn reveal_media(path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !path.is_file() {
        return Err("Файл не найден".into());
    }
    std::process::Command::new("explorer.exe")
        .arg(format!("/select,{}", path.display()))
        .spawn()
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
async fn delete_media(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);
        if !path.is_file() || !is_media(&path) {
            return Err("Файл не найден или его формат не поддерживается".to_string());
        }
        trash::delete(&path).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![list_drives, scan_media, classify_media, prepare_media, prepare_cover, reveal_media, delete_media])
        .run(tauri::generate_context!())
        .expect("FindMusic failed to start");
}

#[cfg(test)]
mod tests {
    use super::{classify_score, image_score};

    #[test]
    fn cover_name_matching() {
        assert_eq!(image_score("Artist - Song", "Artist Song"), 100);
        assert_eq!(image_score("Artist - Song", "Song"), 80);
        assert_eq!(image_score("Unrelated", "cover"), 20);
        assert_eq!(image_score("Unrelated", "other"), 0);
    }

    #[test]
    fn music_scoring_keeps_untagged_tracks_reviewable() {
        assert!(classify_score("C:\\Users\\Lev\\track.mp4", &None, &None, &None, Some(87), true) >= 3);
        assert!((0..3).contains(&classify_score("C:\\Users\\Lev\\track.mp3", &None, &None, &None, Some(180), false)));
        assert!(classify_score("E:\\torrent\\Some Game\\OST\\song.mp3", &Some("Artist".into()), &Some("Title".into()), &Some("Album".into()), Some(180), true) < 0);
        assert!(classify_score("C:\\temp\\click.wav", &None, &None, &None, Some(3), false) < 0);
    }
}
