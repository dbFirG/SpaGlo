use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use lofty::file::TaggedFileExt;
use lofty::picture::PictureType;

use crate::tracks::open_tagged;

#[tauri::command]
pub async fn get_cover(path: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || read_cover(Path::new(&path)))
        .await
        .ok()
        .flatten()
}

fn read_cover(path: &Path) -> Option<String> {
    let tagged = open_tagged(path).ok()?;

    let pictures = || tagged.tags().iter().flat_map(|tag| tag.pictures().iter());

    let picture = pictures()
        .find(|picture| picture.pic_type() == PictureType::CoverFront)
        .or_else(|| pictures().next())?;

    let data = picture.data();
    if data.is_empty() {
        return None;
    }

    let mime: &str = match sniff_mime(data) {
        Some(mime) => mime,
        None => picture
            .mime_type()
            .map(|mime| mime.as_str())
            .filter(|mime| mime.starts_with("image/"))
            .unwrap_or("image/jpeg"),
    };

    Some(format!("data:{mime};base64,{}", STANDARD.encode(data)))
}

fn sniff_mime(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if data.starts_with(b"GIF8") {
        Some("image/gif")
    } else if data.starts_with(b"BM") {
        Some("image/bmp")
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}
