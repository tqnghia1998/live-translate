use crate::config::user_data_dir;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::PathBuf;

pub const VOCAL_MODEL_FILENAME: &str = "UVR-MDX-NET-Inst_HQ_4.onnx";
pub const VOCAL_MODEL_EXPECTED_BYTES: u64 = 59_074_342;
pub const VOCAL_MODEL_EXPECTED_SHA256: &str =
    "3c4b5b9b05090fdf238f38ba5046813982d50e2a652e9cb3324ea79720c3c9c8";

pub const VOCAL_MODEL_URLS: &[&str] = &[
    "https://huggingface.co/aaatmy/uvr-mdx-net-onnx/resolve/main/UVR-MDX-NET-Inst_HQ_4.onnx",
    "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_4.onnx",
];

pub fn get_vocal_models_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("VOCAL_MODEL_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    user_data_dir().join("models").join("vocal-separator")
}

pub fn get_vocal_model_path() -> PathBuf {
    get_vocal_models_dir().join(VOCAL_MODEL_FILENAME)
}

pub fn is_vocal_model_installed() -> bool {
    let path = get_vocal_model_path();
    fs::metadata(&path)
        .map(|m| m.is_file() && m.len() == VOCAL_MODEL_EXPECTED_BYTES)
        .unwrap_or(false)
}

pub async fn ensure_vocal_model_downloaded<F>(mut on_progress: F) -> Result<PathBuf, String>
where
    F: FnMut(u8) + Send,
{
    let model_path = get_vocal_model_path();
    if is_vocal_model_installed() {
        on_progress(100);
        return Ok(model_path);
    }

    if let Some(parent) = model_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create model directory: {e}"))?;
    }

    let client = reqwest::Client::builder()
        .user_agent("universal-live-translator/1.0")
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))?;

    let tmp_path = model_path.with_extension("onnx.tmp");
    let mut last_err = String::from("Failed to download AI vocal separation model.");

    for &url in VOCAL_MODEL_URLS {
        match download_and_verify(&client, url, &tmp_path, &mut on_progress).await {
            Ok(()) => {
                fs::rename(&tmp_path, &model_path)
                    .map_err(|e| format!("Failed to finalize model file: {e}"))?;
                on_progress(100);
                return Ok(model_path);
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                last_err = e;
            }
        }
    }

    Err(last_err)
}

async fn download_and_verify<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &PathBuf,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(u8),
{
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Download request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} downloading vocal model", resp.status()));
    }
    let total = resp.content_length().unwrap_or(VOCAL_MODEL_EXPECTED_BYTES);
    let mut file =
        fs::File::create(dest).map_err(|e| format!("Failed to create temp model file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_pct: i16 = -1;
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("Download stream error: {e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("Failed to write model file: {e}"))?;
        hasher.update(&chunk);
        received += chunk.len() as u64;
        let pct = ((received as f64 / total.max(1) as f64) * 100.0).round().min(99.0) as i16;
        if pct != last_pct {
            last_pct = pct;
            on_progress(pct as u8);
        }
    }
    file.flush()
        .map_err(|e| format!("Failed to flush model file: {e}"))?;

    let digest = hex::encode(hasher.finalize());
    if digest != VOCAL_MODEL_EXPECTED_SHA256 {
        return Err(format!(
            "SHA-256 mismatch for AI vocal model (got {})",
            &digest[..12.min(digest.len())]
        ));
    }
    Ok(())
}
