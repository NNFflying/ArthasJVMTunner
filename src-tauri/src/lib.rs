// JVM Tuner Tauri backend.
// Reuses the Arthas attach + HTTP plumbing from Arthas Studio so the webview can talk
// to the local Arthas HTTP API without browser CORS restrictions. Adds an OpenAI
// compatible AI proxy (keeps the browser out of CORS) and report export.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

#[cfg(desktop)]
use tauri_plugin_window_state::StateFlags;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;

#[derive(Serialize)]
pub struct ArthasHttpResponse {
    status: u16,
    body: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArthasArtifact {
    status: u16,
    size: usize,
    content_type: String,
    data_base64: String,
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | bytes[i + 2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = text
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 != 0 {
        return Err("无效的 Base64 数据（长度不是 4 的倍数）".to_string());
    }
    const fn decode_byte(byte: u8, index: usize) -> Option<u32> {
        match byte {
            b'A'..=b'Z' => Some((byte - b'A') as u32),
            b'a'..=b'z' => Some((byte - b'a') as u32 + 26),
            b'0'..=b'9' => Some((byte - b'0') as u32 + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            b'=' if index >= 2 => Some(0),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for chunk in cleaned.chunks_exact(4) {
        let mut vals = [0u32; 4];
        for (index, byte) in chunk.iter().enumerate() {
            vals[index] = decode_byte(*byte, index)
                .ok_or_else(|| "无效的 Base64 数据".to_string())?;
        }
        out.push(((vals[0] << 2) | (vals[1] >> 4)) as u8);
        if chunk[2] != b'=' {
            out.push((((vals[1] & 0xf) << 4) | (vals[2] >> 2)) as u8);
        }
        if chunk[3] != b'=' {
            out.push((((vals[2] & 0x3) << 6) | vals[3]) as u8);
        }
    }
    Ok(out)
}

fn safe_download_filename(raw: &str) -> Result<String, String> {
    let name = raw.trim().replace('\\', "/");
    let name = name
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() || name == "." || name == ".." || name.contains(':') {
        return Err("无效的下载文件名".to_string());
    }
    Ok(name)
}

fn save_download_to_dir(dir: &Path, filename: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let name = safe_download_filename(filename)?;
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("无法创建下载目录 {}：{e}", dir.display()))?;
    let candidate_name = |attempt: usize| -> String {
        if attempt == 0 {
            name.clone()
        } else {
            Path::new(&name)
                .file_stem()
                .map(|stem| {
                    let ext = Path::new(&name)
                        .extension()
                        .and_then(|e| e.to_str())
                        .map(|e| format!(".{e}"))
                        .unwrap_or_default();
                    format!("{} ({attempt}){ext}", stem.to_string_lossy())
                })
                .unwrap_or_else(|| name.clone())
        }
    };
    let mut path = dir.join(candidate_name(0));
    let mut attempt = 1;
    while path.exists() {
        path = dir.join(candidate_name(attempt));
        attempt += 1;
        if attempt > 1000 {
            return Err("下载文件名冲突过多".to_string());
        }
    }
    std::fs::write(&path, bytes)
        .map_err(|e| format!("写入下载文件 {} 失败：{e}", path.display()))?;
    Ok(path)
}

#[tauri::command]
fn save_download(
    app: tauri::AppHandle,
    filename: String,
    content: String,
    is_base64: Option<bool>,
) -> Result<String, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法解析应用数据目录：{e}"))?;
    let downloads = data_dir.join("downloads");
    let bytes = if is_base64.unwrap_or(false) {
        base64_decode(&content)?
    } else {
        content.into_bytes()
    };
    let path = save_download_to_dir(&downloads, &filename, &bytes)?;
    Ok(path.display().to_string())
}

fn encode_url_path_segment(segment: &str) -> String {
    let mut out = String::new();
    for b in segment.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// Validate that an artifact path is a flat file under arthas-output/ (no traversal, no nested dirs).
fn validate_artifact_path(path: &str) -> Result<String, String> {
    let normalized = path.trim().replace('\\', "/");
    let trimmed = normalized.trim_start_matches('/');
    let rest = trimmed
        .strip_prefix("arthas-output/")
        .ok_or_else(|| "仅支持下载 arthas-output/ 目录下的文件；其他路径请复制后在目标主机获取".to_string())?;
    if rest.is_empty() || rest.contains('/') || rest.contains("..") || rest.contains(':') {
        return Err("仅支持 arthas-output/ 下的单层文件（不支持子目录或路径穿越）".to_string());
    }
    Ok(rest.to_string())
}

fn read_http_response_with_headers<R: BufRead>(reader: &mut R) -> Result<(u16, String, Vec<u8>), String> {
    let mut status_line = Vec::new();
    let read = reader.read_until(b'\n', &mut status_line).map_err(map_read_error)?;
    if read == 0 {
        return Err("Arthas 返回了空响应".to_string());
    }
    let status_text = String::from_utf8_lossy(&status_line);
    let mut parts = status_text.split_whitespace();
    let protocol = parts.next().unwrap_or("");
    if !protocol.starts_with("HTTP/") {
        return Err(format!("无效的 HTTP 响应：{}", status_text.trim()));
    }
    let status: u16 = parts
        .next()
        .ok_or_else(|| format!("无效的 HTTP 状态行：{}", status_text.trim()))?
        .parse()
        .map_err(|_| format!("无效的 HTTP 状态行：{}", status_text.trim()))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut content_type = String::new();
    let mut header_bytes = status_line.len();
    loop {
        let mut line = Vec::new();
        let read = reader.read_until(b'\n', &mut line).map_err(map_read_error)?;
        if read == 0 {
            break;
        }
        header_bytes += read;
        if header_bytes > MAX_HEADER_BYTES {
            return Err("Arthas 响应头过大".to_string());
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let name_lower = name.trim().to_ascii_lowercase();
            let value_trimmed = value.trim();
            match name_lower.as_str() {
                "content-length" => content_length = value_trimmed.parse::<usize>().ok(),
                "transfer-encoding" => {
                    chunked = value_trimmed.to_ascii_lowercase().split(',').any(|part| part.trim() == "chunked");
                }
                "content-type" => content_type = value_trimmed.to_string(),
                _ => {}
            }
        }
    }

    let body = if chunked {
        read_chunked(reader)?
    } else if let Some(length) = content_length {
        if length > MAX_BODY_BYTES {
            return Err("响应超过 16 MiB 上限".to_string());
        }
        let mut buf = vec![0u8; length];
        reader.read_exact(&mut buf).map_err(|e| {
            if e.kind() == ErrorKind::UnexpectedEof {
                "响应不完整：连接提前关闭".to_string()
            } else {
                map_read_error(e)
            }
        })?;
        buf
    } else {
        let mut buf = Vec::new();
        let mut limited = reader.take((MAX_BODY_BYTES + 1) as u64);
        limited.read_to_end(&mut buf).map_err(map_read_error)?;
        if buf.len() > MAX_BODY_BYTES {
            return Err("响应超过 16 MiB 上限".to_string());
        }
        buf
    };
    Ok((status, content_type, body))
}

fn http_get_bytes(base_url: &str, path: &str, timeout_ms: u64) -> Result<(u16, String, Vec<u8>), String> {
    let parsed = parse_base_url(base_url)?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let addrs: Vec<_> = parsed
        .address
        .to_socket_addrs()
        .map_err(|e| format!("无法解析地址 {}：{e}", parsed.address))?
        .collect();
    let mut stream: Option<TcpStream> = None;
    let mut last_err: Option<std::io::Error> = None;
    for addr in addrs {
        let remaining = remaining_timeout(&deadline)?;
        match TcpStream::connect_timeout(&addr, remaining.min(Duration::from_millis(4000))) {
            Ok(s) => { stream = Some(s); break; }
            Err(e) => last_err = Some(e),
        }
    }
    let mut stream = stream
        .ok_or_else(|| map_connect_error(last_err, &parsed.address, base_url.trim()))?;
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        path, parsed.authority
    );
    stream
        .set_write_timeout(Some(remaining_timeout(&deadline)?))
        .map_err(map_read_error)?;
    stream.write_all(request.as_bytes()).map_err(map_read_error)?;
    stream.flush().map_err(map_read_error)?;
    stream
        .set_read_timeout(Some(remaining_timeout(&deadline)?))
        .map_err(map_read_error)?;
    let mut reader = BufReader::new(stream);
    read_http_response_with_headers(&mut reader)
}

#[tauri::command]
async fn arthas_get_artifact(base_url: String, path: String) -> Result<ArthasArtifact, String> {
    let file = validate_artifact_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = parse_base_url(&base_url)?;
        let base_path = parsed.path.trim_end_matches("/api");
        let url_path = if base_path.is_empty() {
            format!("/arthas-output/{}", encode_url_path_segment(&file))
        } else {
            format!("{}/arthas-output/{}", base_path, encode_url_path_segment(&file))
        };
        let (status, content_type, bytes) = http_get_bytes(&base_url, &url_path, 30_000)?;
        Ok(ArthasArtifact {
            status,
            size: bytes.len(),
            content_type,
            data_base64: base64_encode(&bytes),
        })
    })
    .await
    .map_err(|e| format!("内部任务失败：{e}"))?
}

#[tauri::command]
async fn arthas_post(
    base_url: String,
    body: serde_json::Value,
    timeout_ms: Option<u64>,
) -> Result<ArthasHttpResponse, String> {
    let timeout = timeout_ms.unwrap_or(15_000).clamp(500, 60_000);
    tauri::async_runtime::spawn_blocking(move || post_json(&base_url, &body, timeout))
        .await
        .map_err(|e| format!("内部任务失败：{e}"))?
}

struct ParsedUrl {
    authority: String,
    address: String,
    path: String,
}

fn parse_base_url(base_url: &str) -> Result<ParsedUrl, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let rest = trimmed.strip_prefix("http://").ok_or_else(|| {
        "仅支持 http:// 地址（Arthas HTTP API 默认 http://127.0.0.1:8563）".to_string()
    })?;
    if rest.is_empty() {
        return Err("Arthas 服务地址为空".to_string());
    }
    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("Arthas 服务地址缺少主机名".to_string());
    }
    if authority.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Arthas 服务地址包含非法字符".to_string());
    }
    if base_path.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Arthas 服务路径包含非法字符".to_string());
    }

    let address = if authority.starts_with('[') {
        match authority.rfind(']') {
            Some(end) => {
                let after = &authority[end + 1..];
                if after.is_empty() {
                    format!("{authority}:80")
                } else if let Some(port) = after.strip_prefix(':') {
                    port.parse::<u16>()
                        .map_err(|_| "Arthas 服务端口格式不正确".to_string())?;
                    authority.to_string()
                } else {
                    return Err("IPv6 地址格式不正确".to_string());
                }
            }
            None => return Err("IPv6 地址格式不正确".to_string()),
        }
    } else if let Some((_, port)) = authority.rsplit_once(':') {
        if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
            return Err("Arthas 服务端口格式不正确".to_string());
        }
        port.parse::<u16>()
            .map_err(|_| "Arthas 服务端口格式不正确".to_string())?;
        authority.to_string()
    } else {
        format!("{authority}:80")
    };

    let path = if base_path.is_empty() {
        "/api".to_string()
    } else {
        format!("{}/api", base_path.trim_end_matches('/'))
    };

    Ok(ParsedUrl {
        authority: authority.to_string(),
        address,
        path,
    })
}

fn map_connect_error(err: Option<std::io::Error>, address: &str, base_url: &str) -> String {
    match err {
        Some(e) if e.kind() == ErrorKind::ConnectionRefused => format!(
            "连接被拒绝：请确认目标 JVM 已启动 Arthas，且 {base_url} 的 HTTP 端口可访问"
        ),
        Some(e) if e.kind() == ErrorKind::TimedOut => {
            format!("连接超时：{base_url}（{address}）")
        }
        Some(e) => format!("无法连接 Arthas（{base_url}）：{e}"),
        None => format!("连接超时：{base_url}（{address}）"),
    }
}

fn map_read_error(e: std::io::Error) -> String {
    match e.kind() {
        ErrorKind::TimedOut | ErrorKind::WouldBlock => {
            "请求超时：Arthas 在限定时间内没有返回结果".to_string()
        }
        _ => format!("读取 Arthas 响应失败：{e}"),
    }
}

fn remaining_timeout(deadline: &Instant) -> Result<Duration, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        Err("请求超时：Arthas 在限定时间内没有完成响应".to_string())
    } else {
        Ok(remaining)
    }
}

fn read_http_response<R: BufRead>(reader: &mut R) -> Result<(u16, Vec<u8>), String> {
    let mut status_line = Vec::new();
    let read = reader.read_until(b'\n', &mut status_line).map_err(map_read_error)?;
    if read == 0 {
        return Err("Arthas 返回了空响应".to_string());
    }
    let status_text = String::from_utf8_lossy(&status_line);
    let mut parts = status_text.split_whitespace();
    let protocol = parts.next().unwrap_or("");
    if !protocol.starts_with("HTTP/") {
        return Err(format!("无效的 HTTP 响应：{}", status_text.trim()));
    }
    let status: u16 = parts
        .next()
        .ok_or_else(|| format!("无效的 HTTP 状态行：{}", status_text.trim()))?
        .parse()
        .map_err(|_| format!("无效的 HTTP 状态行：{}", status_text.trim()))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut header_bytes = status_line.len();
    loop {
        let mut line = Vec::new();
        let read = reader.read_until(b'\n', &mut line).map_err(map_read_error)?;
        if read == 0 {
            break;
        }
        header_bytes += read;
        if header_bytes > MAX_HEADER_BYTES {
            return Err("Arthas 响应头过大".to_string());
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let name_lower = name.trim().to_ascii_lowercase();
            let value_trimmed = value.trim();
            match name_lower.as_str() {
                "content-length" => {
                    content_length = value_trimmed.parse::<usize>().ok();
                }
                "transfer-encoding" => {
                    chunked = value_trimmed
                        .to_ascii_lowercase()
                        .split(',')
                        .any(|part| part.trim() == "chunked");
                }
                _ => {}
            }
        }
    }

    let body = if chunked {
        read_chunked(reader)?
    } else if let Some(length) = content_length {
        if length > MAX_BODY_BYTES {
            return Err("Arthas 响应超过 16 MiB 上限".to_string());
        }
        let mut buf = vec![0u8; length];
        reader.read_exact(&mut buf).map_err(|e| {
            if e.kind() == ErrorKind::UnexpectedEof {
                "Arthas 响应不完整：连接提前关闭".to_string()
            } else {
                map_read_error(e)
            }
        })?;
        buf
    } else {
        let mut buf = Vec::new();
        let mut limited = reader.take((MAX_BODY_BYTES + 1) as u64);
        limited.read_to_end(&mut buf).map_err(map_read_error)?;
        if buf.len() > MAX_BODY_BYTES {
            return Err("Arthas 响应超过 16 MiB 上限".to_string());
        }
        buf
    };

    Ok((status, body))
}

fn read_chunked<R: BufRead>(reader: &mut R) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let mut size_line = Vec::new();
        let read = reader.read_until(b'\n', &mut size_line).map_err(map_read_error)?;
        if read == 0 {
            return Err("chunked 响应意外结束".to_string());
        }
        let text = String::from_utf8_lossy(&size_line);
        let size_part = text.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_part, 16)
            .map_err(|_| format!("无效的 chunk 长度：{size_part}"))?;
        if size == 0 {
            loop {
                let mut trailer = Vec::new();
                let read = reader.read_until(b'\n', &mut trailer).map_err(map_read_error)?;
                if read == 0 || trailer == b"\r\n" || trailer == b"\n" {
                    break;
                }
            }
            break;
        }
        if out.len().saturating_add(size) > MAX_BODY_BYTES {
            return Err("Arthas 响应超过 16 MiB 上限".to_string());
        }
        let start = out.len();
        out.resize(start + size, 0);
        reader.read_exact(&mut out[start..]).map_err(|e| {
            if e.kind() == ErrorKind::UnexpectedEof {
                "chunked 响应不完整".to_string()
            } else {
                map_read_error(e)
            }
        })?;
        let mut crlf = Vec::new();
        let read = reader.read_until(b'\n', &mut crlf).map_err(map_read_error)?;
        if read == 0 {
            return Err("chunked 响应不完整".to_string());
        }
    }
    Ok(out)
}

fn post_json(
    base_url: &str,
    body: &serde_json::Value,
    timeout_ms: u64,
) -> Result<ArthasHttpResponse, String> {
    let parsed = parse_base_url(base_url)?;
    let payload = serde_json::to_vec(body).map_err(|e| format!("请求序列化失败：{e}"))?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);

    let addrs: Vec<_> = parsed
        .address
        .to_socket_addrs()
        .map_err(|e| format!("无法解析地址 {}：{e}", parsed.address))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("无法解析地址 {}", parsed.address));
    }

    let mut stream: Option<TcpStream> = None;
    let mut last_err: Option<std::io::Error> = None;
    for addr in addrs {
        let remaining = remaining_timeout(&deadline)?;
        match TcpStream::connect_timeout(&addr, remaining.min(Duration::from_millis(4000))) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let mut stream =
        stream.ok_or_else(|| map_connect_error(last_err, &parsed.address, base_url.trim()))?;

    let request_head = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        parsed.path,
        parsed.authority,
        payload.len()
    );

    stream
        .set_write_timeout(Some(remaining_timeout(&deadline)?))
        .map_err(|e| format!("设置写超时失败：{e}"))?;
    stream
        .write_all(request_head.as_bytes())
        .and_then(|_| stream.write_all(&payload))
        .and_then(|_| stream.flush())
        .map_err(|e| match e.kind() {
            ErrorKind::TimedOut | ErrorKind::WouldBlock => {
                "请求超时：发送请求超时".to_string()
            }
            _ => format!("向 Arthas 发送请求失败：{e}"),
        })?;

    stream
        .set_read_timeout(Some(remaining_timeout(&deadline)?))
        .map_err(|e| format!("设置读超时失败：{e}"))?;
    let mut reader = BufReader::new(stream);
    let (status, body_bytes) = read_http_response(&mut reader)?;
    Ok(ArthasHttpResponse {
        status,
        body: String::from_utf8_lossy(&body_bytes).into_owned(),
    })
}

// ---------- P1.5: local JVM discovery + automatic Arthas attach ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct JavaProcess {
    pid: u32,
    name: String,
    main: String,
    args: String,
    kind: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JavaProcessList {
    java_home: Option<String>,
    processes: Vec<JavaProcess>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachResult {
    pid: u32,
    base_url: String,
    http_port: u16,
    telnet_port: Option<u16>,
    version: String,
    reused: bool,
    launcher_pid: Option<u32>,
}

#[derive(Clone)]
struct ManagedAttach {
    pid: u32,
    base_url: String,
    http_port: u16,
}

#[derive(Default)]
struct AttachManager {
    lock: Mutex<()>,
    children: Mutex<HashMap<u32, Child>>,
    active: Mutex<Option<ManagedAttach>>,
}

fn tool_exe_name(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    }
}

fn find_jdk_tool(tool: &str) -> Option<PathBuf> {
    let exe = tool_exe_name(tool);
    for var in ["ARTHAS_STUDIO_JAVA_HOME", "JAVA_HOME"] {
        if let Ok(home) = std::env::var(var) {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed).join("bin").join(&exe);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(&exe);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    // Local development fallback: scan a configurable JDK root (E:\MyDevelopTool\jdk by default).
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(root) = std::env::var("ARTHAS_STUDIO_JDK_ROOT") {
        if !root.trim().is_empty() {
            roots.push(PathBuf::from(root));
        }
    }
    roots.push(PathBuf::from(r"E:\MyDevelopTool\jdk"));
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        let mut dirs: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| path.is_dir())
            .collect();
        dirs.sort();
        dirs.reverse();
        for dir in dirs {
            let candidate = dir.join("bin").join(&exe);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn legacy_arthas_lib_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let dir = PathBuf::from(home).join(".arthas").join("lib");
    dir.is_dir().then_some(dir)
}

fn has_arthas_distribution(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry.path().join("arthas").join("arthas-core.jar").is_file()
    })
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_all(&from, &to)?;
        } else if file_type.is_file() {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Seed `<install>/app-data/arthas-lib` from the legacy `~/.arthas/lib` cache.
///
/// arthas-boot queries the remote repository when ARTHAS_LIB_DIR has no local version,
/// which can take much longer than the 25s attach timeout (or hang offline). Copying the
/// existing cache keeps the first attach fast while still keeping all data next to the app.
fn ensure_arthas_lib_cache(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    if has_arthas_distribution(dir) {
        return Ok(());
    }
    if let Some(legacy) = legacy_arthas_lib_dir() {
        copy_dir_all(&legacy, dir)?;
    }
    Ok(())
}

/// Strip the Windows verbatim (\\?\) prefix so Java can load classes from the
/// Arthas distribution under ARTHAS_LIB_DIR. app_data_dir() is canonicalized and
/// therefore often carries this prefix; arthas-boot turns ARTHAS_LIB_DIR into a
/// classpath entry, and the JVM fails to resolve \\?\ paths (ClassNotFoundException
/// com.taobao.arthas.core.Arthas -> attach fail, exit code 1).
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if let Some(unc) = rest.strip_prefix("UNC\\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn find_boot_jar_beside(exe_dir: &Path) -> Option<PathBuf> {
    let candidates = [
        exe_dir.join("resources").join("arthas-boot.jar"),
        exe_dir.join("arthas-boot.jar"),
        exe_dir.join("tools").join("arthas-boot.jar"),
        exe_dir
            .join("..")
            .join("..")
            .join("..")
            .join("..")
            .join("tools")
            .join("arthas-boot.jar"),
    ];
    candidates.into_iter().find(|path| path.is_file())
}

fn find_boot_jar() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("ARTHAS_STUDIO_BOOT_JAR") {
        let path = PathBuf::from(value.trim());
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Some(found) = find_boot_jar_beside(dir) {
                return Some(found);
            }
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("arthas-boot.jar"),
    );
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("tools")
            .join("arthas-boot.jar"),
    );
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("tools").join("arthas-boot.jar"));
        candidates.push(cwd.join("resources").join("arthas-boot.jar"));
        candidates.push(cwd.join("..").join("tools").join("arthas-boot.jar"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max).collect();
        out.push('…');
        out
    }
}

fn split_jps_main_args(rest: &str) -> (&str, &str) {
    let first = rest.split_whitespace().next().unwrap_or("");
    let first_lower = first.to_ascii_lowercase();
    let looks_like_path = first.contains('/') || first.contains('\\') || first_lower.ends_with(".jar");
    if looks_like_path {
        if let Some(idx) = rest.find(".jar") {
            let end = idx + 4;
            if end == rest.len() || rest[end..].starts_with(char::is_whitespace) {
                return (rest[..end].trim(), rest[end..].trim());
            }
        }
    }
    match rest.split_once(char::is_whitespace) {
        Some((first, remainder)) => (first.trim(), remainder.trim()),
        None => (rest, ""),
    }
}

fn parse_jps_output(stdout: &str) -> Vec<JavaProcess> {
    let mut known: Vec<JavaProcess> = Vec::new();
    let mut unknown: Vec<JavaProcess> = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let pid = match parts.next().and_then(|value| value.parse::<u32>().ok()) {
            Some(pid) => pid,
            None => continue,
        };
        let rest = parts.next().unwrap_or("").trim();
        let (main, args) = split_jps_main_args(rest);
        let lower_main = main.to_ascii_lowercase();
        let lower_args = args.to_ascii_lowercase();
        if lower_main.contains("sun.tools.jps")
            || lower_main.contains("jdk.jcmd")
            || lower_main.ends_with("jps")
            || lower_main.contains("arthas-boot.jar")
            || lower_args.contains("arthas-boot.jar")
        {
            continue;
        }
        let (kind, name) = if main.is_empty() {
            ("unknown", "Java 进程".to_string())
        } else if lower_main.ends_with(".jar") {
            let base = Path::new(main)
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or(main);
            ("jar", base.to_string())
        } else {
            ("class", main.to_string())
        };
        let process = JavaProcess {
            pid,
            name: truncate_chars(&name, 120),
            main: truncate_chars(main, 260),
            args: truncate_chars(args, 420),
            kind: kind.to_string(),
        };
        if kind == "unknown" {
            unknown.push(process);
        } else {
            known.push(process);
        }
    }
    known.extend(unknown);
    known
}

fn list_java_processes_blocking() -> Result<JavaProcessList, String> {
    let jps = find_jdk_tool("jps").ok_or_else(|| {
        "未找到 jps：请确认已安装 JDK，并将 JAVA_HOME/bin 或 jps 加入 PATH（也可设置 ARTHAS_STUDIO_JAVA_HOME）。"
            .to_string()
    })?;
    let mut command = Command::new(&jps);
    command.arg("-lm");
    configure_hidden_command(&mut command);
    let output = command
        .output()
        .map_err(|e| format!("执行 jps 失败：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("jps 返回错误：{}", stderr.trim()));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let java_home = jps
        .parent()
        .and_then(|bin| bin.parent())
        .map(|path| path.to_string_lossy().into_owned());
    Ok(JavaProcessList {
        java_home,
        processes: parse_jps_output(&stdout),
    })
}

#[tauri::command]
async fn list_java_processes() -> Result<JavaProcessList, String> {
    tauri::async_runtime::spawn_blocking(list_java_processes_blocking)
        .await
        .map_err(|e| format!("内部任务失败：{e}"))?
}

fn configure_hidden_command(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

fn tcp_port_open(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(180)).is_ok()
}

fn is_port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn version_from_exec_response(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    if json.get("state").and_then(|v| v.as_str()) != Some("SUCCEEDED") {
        return None;
    }
    let results = json.get("body")?.get("results")?.as_array()?;
    results
        .iter()
        .find(|item| item.get("type").and_then(|v| v.as_str()) == Some("version"))
        .and_then(|item| item.get("version"))
        .and_then(|v| v.as_str())
        .map(|v| v.to_string())
}

fn session_pid_from_exec_response(body: &str) -> Option<u32> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let results = json.get("body")?.get("results")?.as_array()?;
    results
        .iter()
        .find(|item| item.get("type").and_then(|v| v.as_str()) == Some("session"))
        .and_then(|item| item.get("javaPid"))
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok())
}

fn query_arthas_version(base_url: &str) -> Option<String> {
    let body = serde_json::json!({ "action": "exec", "command": "version", "execTimeout": "2000" });
    let response = post_json(base_url, &body, 1500).ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    version_from_exec_response(&response.body)
}

fn probe_arthas_pid(port: u16, pid: u32) -> bool {
    if !tcp_port_open(port) {
        return false;
    }
    let base_url = format!("http://127.0.0.1:{port}");
    let body = serde_json::json!({ "action": "exec", "command": "session", "execTimeout": "1500" });
    let Ok(response) = post_json(&base_url, &body, 1800) else {
        return false;
    };
    if !(200..300).contains(&response.status) {
        return false;
    }
    session_pid_from_exec_response(&response.body) == Some(pid)
}

fn find_existing_arthas_for_pid(pid: u32) -> Option<u16> {
    (8563u16..=8575).find(|port| probe_arthas_pid(*port, pid))
}

fn stop_managed(state: &AttachManager) {
    let prev = state
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let Some(prev) = prev else { return };
    // Only stop the endpoint when it still serves the previous target JVM: the port may already
    // have been reused by a new attach (e.g. the user detached and attached another process on the
    // same port), and stopping blindly would kill the fresh Arthas server.
    let reachable = tcp_port_open(prev.http_port) && probe_arthas_pid(prev.http_port, prev.pid);
    if reachable {
        let body = serde_json::json!({ "action": "exec", "command": "stop", "execTimeout": "1000" });
        let _ = post_json(&prev.base_url, &body, 1400);
    }
    if let Ok(mut children) = state.children.lock() {
        if let Some(mut child) = children.remove(&prev.pid) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if reachable {
        std::thread::sleep(Duration::from_millis(250));
    }
}

fn attach_jvm_blocking(app: &tauri::AppHandle, pid: u32) -> Result<AttachResult, String> {
    if pid == 0 {
        return Err("无效的进程 PID".to_string());
    }
    let state = app.state::<AttachManager>();
    let _guard = state.lock.lock().unwrap_or_else(|e| e.into_inner());

    // Reuse the attach launched by this app if it still serves the same PID.
    {
        let active = state
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(prev) = active {
            if prev.pid == pid && probe_arthas_pid(prev.http_port, pid) {
                let version =
                    query_arthas_version(&prev.base_url).unwrap_or_else(|| "unknown".to_string());
                return Ok(AttachResult {
                    pid,
                    base_url: prev.base_url,
                    http_port: prev.http_port,
                    telnet_port: None,
                    version,
                    reused: true,
                    launcher_pid: None,
                });
            }
        }
    }

    // Reuse an externally started Arthas HTTP server already attached to this PID.
    if let Some(port) = find_existing_arthas_for_pid(pid) {
        let active_pid = state
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|a| a.pid);
        if active_pid.is_some() && active_pid != Some(pid) {
            stop_managed(&state);
        }
        let base_url = format!("http://127.0.0.1:{port}");
        let version = query_arthas_version(&base_url).unwrap_or_else(|| "unknown".to_string());
        return Ok(AttachResult {
            pid,
            base_url,
            http_port: port,
            telnet_port: None,
            version,
            reused: true,
            launcher_pid: None,
        });
    }

    let java = find_jdk_tool("java").ok_or_else(|| {
        "未找到 java：请确认已安装 JDK，并设置 JAVA_HOME 或将 java 加入 PATH。".to_string()
    })?;
    let boot_jar = find_boot_jar().ok_or_else(|| {
        "未找到 arthas-boot.jar：请设置 ARTHAS_STUDIO_BOOT_JAR，或保留 p0/tools/arthas-boot.jar。"
            .to_string()
    })?;

    let http_port = (8563u16..=8575)
        .find(|port| is_port_free(*port))
        .ok_or_else(|| "没有可用的 Arthas HTTP 端口（8563–8575 均被占用）".to_string())?;
    let telnet_port = (3658u16..=3688)
        .find(|port| is_port_free(*port))
        .ok_or_else(|| "没有可用的 Arthas Telnet 端口（3658–3688 均被占用）".to_string())?;

    let mut command = Command::new(&java);
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法解析应用数据目录：{e}"))?;
    let arthas_lib_dir = strip_verbatim_prefix(&app_data_dir.join("arthas-lib"));
    ensure_arthas_lib_cache(&arthas_lib_dir)
        .map_err(|e| format!("无法准备 Arthas 缓存目录 {}：{e}", arthas_lib_dir.display()))?;
    command.env("ARTHAS_LIB_DIR", &arthas_lib_dir);
    command
        .arg("-jar")
        .arg(&boot_jar)
        .arg("--attach-only")
        .arg("--http-port")
        .arg(http_port.to_string())
        .arg("--telnet-port")
        .arg(telnet_port.to_string())
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_hidden_command(&mut command);

    let child = command
        .spawn()
        .map_err(|e| format!("启动 Arthas 附加进程失败：{e}"))?;
    let launcher_pid = child.id();
    state
        .children
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(pid, child);

    let base_url = format!("http://127.0.0.1:{http_port}");
    let deadline = Instant::now() + Duration::from_secs(25);
    let mut version: Option<String> = None;
    let mut failure: Option<String> = None;

    while Instant::now() < deadline {
        let exited = {
            let mut children = state.children.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(child) = children.get_mut(&pid) {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if status.success() {
                            children.remove(&pid);
                            None
                        } else {
                            let mut output = String::new();
                            if let Some(mut out) = child.stdout.take() {
                                out.read_to_string(&mut output).ok();
                            }
                            if let Some(mut err) = child.stderr.take() {
                                err.read_to_string(&mut output).ok();
                            }
                            children.remove(&pid);
                            let detail = output.trim();
                            Some(if detail.is_empty() {
                                format!("Arthas 附加进程提前退出（{status}）")
                            } else {
                                format!("Arthas 附加进程提前退出（{status}）：{detail}")
                            })
                        }
                    }
                    _ => None,
                }
            } else {
                None
            }
        };
        if let Some(reason) = exited {
            failure = Some(reason);
            break;
        }
        if let Some(found) = query_arthas_version(&base_url) {
            version = Some(found);
            break;
        }
        std::thread::sleep(Duration::from_millis(350));
    }

    let Some(version) = version else {
        if let Ok(mut children) = state.children.lock() {
            if let Some(mut child) = children.remove(&pid) {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        let reason = failure.unwrap_or_else(|| {
            "等待 Arthas HTTP API 超时（25 秒）。请确认目标 JVM 允许 Attach，且端口未被占用。"
                .to_string()
        });
        return Err(reason);
    };

    // Only stop the previously managed attach after the new target is ready, so a failed switch
    // leaves the existing connection untouched.
    stop_managed(&state);
    *state.active.lock().unwrap_or_else(|e| e.into_inner()) = Some(ManagedAttach {
        pid,
        base_url: base_url.clone(),
        http_port,
    });

    Ok(AttachResult {
        pid,
        base_url,
        http_port,
        telnet_port: Some(telnet_port),
        version,
        reused: false,
        launcher_pid: Some(launcher_pid),
    })
}

#[tauri::command]
async fn attach_jvm(app: tauri::AppHandle, pid: u32) -> Result<AttachResult, String> {
    tauri::async_runtime::spawn_blocking(move || attach_jvm_blocking(&app, pid))
        .await
        .map_err(|e| format!("内部任务失败：{e}"))?
}

fn port_from_base_url(base_url: &str) -> Option<u16> {
    let parsed = parse_base_url(base_url).ok()?;
    let (_, port) = parsed.address.rsplit_once(':')?;
    port.parse::<u16>().ok()
}

fn stop_arthas_endpoint(base_url: &str) {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return;
    }
    if let Some(port) = port_from_base_url(trimmed) {
        if !tcp_port_open(port) {
            return;
        }
    }
    let body = serde_json::json!({ "action": "exec", "command": "stop", "execTimeout": "1000" });
    let _ = post_json(trimmed, &body, 1400);
    std::thread::sleep(Duration::from_millis(150));
}

/// Detach from the currently monitored JVM: stop the Arthas instance this app launched (if it is
/// still the same target) and clear the Rust-side attach state so the next attach starts clean.
#[tauri::command]
async fn detach_jvm(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AttachManager>();
        stop_managed(state.inner());
    })
    .await
    .map_err(|e| format!("内部任务失败：{e}"))?;
    Ok(())
}

#[tauri::command]
async fn shutdown_app(app: tauri::AppHandle, base_url: Option<String>) -> Result<(), String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        {
            let state = handle.state::<AttachManager>();
            stop_managed(state.inner());
        }
        if let Some(url) = base_url {
            stop_arthas_endpoint(&url);
        }
        handle.exit(0);
    });
    Ok(())
}

// ---------- JVM Tuner: transparent always-on-top overlay windows ----------

const OVERLAY_WIDTH: f64 = 360.0;
const OVERLAY_SECTIONS: [(&str, &str, f64, f64); 5] = [
    ("heapTrend", "堆内存趋势", 380.0, 210.0),
    ("heapPools", "堆内存池", 360.0, 160.0),
    ("generations", "分代 / Metaspace", 380.0, 195.0),
    ("nonheapPools", "非堆内存池", 360.0, 250.0),
    ("gcRate", "GC 频率", 380.0, 195.0),
];

fn is_overlay_label(label: &str) -> bool {
    label == "overlay" || label.starts_with("overlay-")
}

fn overlay_labels(app: &tauri::AppHandle) -> Vec<String> {
    app.webview_windows()
        .into_keys()
        .filter(|label| is_overlay_label(label))
        .collect()
}

fn close_overlay_by_label(app: &tauri::AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.close();
    }
}

fn create_overlay_window(
    app: &tauri::AppHandle,
    label: &str,
    title: &str,
    width: f64,
    height: f64,
    index: usize,
) -> Result<(), String> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title(title)
    .inner_size(width, height)
    .min_inner_size(220.0, 80.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(true)
    .focused(false)
    .build()
    .map_err(|e| format!("创建悬浮窗失败：{e}"))?;
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        let mon_w = size.width as f64 / scale;
        let mon_h = size.height as f64 / scale;
        let base_y = (mon_h - 260.0 - 96.0).max(24.0);
        let x = (24.0 + index as f64 * 36.0).min((mon_w - width - 16.0).max(16.0));
        let y = (base_y + index as f64 * 28.0).min((mon_h - height - 16.0).max(16.0));
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    }
    let _ = window.show();
    Ok(())
}

#[tauri::command]
async fn sync_overlay_windows(
    app: tauri::AppHandle,
    layout: String,
    sections: Vec<String>,
) -> Result<(), String> {
    let separate = layout == "separate";
    let mut desired: Vec<(String, String, f64, f64, usize)> = Vec::new();
    if separate {
        for (idx, (key, title, width, height)) in OVERLAY_SECTIONS.iter().enumerate() {
            if sections.iter().any(|section| section == key) {
                desired.push((
                    format!("overlay-{key}"),
                    format!("JVM Tuner · {title}"),
                    *width,
                    *height,
                    idx,
                ));
            }
        }
    } else {
        desired.push((
            "overlay".to_string(),
            "JVM Tuner 悬浮窗".to_string(),
            OVERLAY_WIDTH,
            240.0,
            0,
        ));
    }
    let desired_labels: Vec<String> = desired.iter().map(|item| item.0.clone()).collect();

    for label in overlay_labels(&app) {
        if !desired_labels.contains(&label) {
            close_overlay_by_label(&app, &label);
        }
    }

    for (label, title, width, height, idx) in &desired {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_always_on_top(true);
        } else {
            create_overlay_window(&app, label, title, *width, *height, *idx)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn close_overlay_window(app: tauri::AppHandle, label: Option<String>) -> Result<(), String> {
    if let Some(label) = label {
        if is_overlay_label(&label) {
            close_overlay_by_label(&app, &label);
        }
    } else {
        for label in overlay_labels(&app) {
            close_overlay_by_label(&app, &label);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_overlay_click_through(app: tauri::AppHandle, ignore: bool) -> Result<(), String> {
    for label in overlay_labels(&app) {
        if let Some(window) = app.get_webview_window(&label) {
            window
                .set_ignore_cursor_events(ignore)
                .map_err(|e| format!("设置鼠标穿透失败：{e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
fn start_overlay_drag(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("overlay") {
        window
            .start_dragging()
            .map_err(|e| format!("拖动悬浮窗失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn resize_overlay(app: tauri::AppHandle, label: String, height: f64) -> Result<(), String> {
    let window = app
        .get_webview_window(&label)
        .or_else(|| app.get_webview_window("overlay"));
    if let Some(window) = window {
        let clamped = height.clamp(80.0, 1200.0);
        let width = window
            .inner_size()
            .ok()
            .map(|size| size.width as f64 / window.scale_factor().unwrap_or(1.0))
            .filter(|w| *w >= 220.0)
            .unwrap_or(OVERLAY_WIDTH);
        window
            .set_size(tauri::LogicalSize::new(width, clamped))
            .map_err(|e| format!("调整悬浮窗大小失败：{e}"))?;
    }
    Ok(())
}

// ---------- JVM Tuner: AI 分析代理（OpenAI 兼容 /chat/completions 与 Anthropic Messages /v1/messages） ----------

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiChatRequest {
    base_url: String,
    /// "openai" (default) or "anthropic" (Anthropic Messages protocol).
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    api_key: String,
    model: String,
    system_prompt: String,
    user_prompt: String,
    /// JVM PID: isolates the in-launch AI conversation context per JVM process.
    #[serde(default)]
    context_pid: Option<u32>,
    #[serde(default)]
    process_name: Option<String>,
    /// Compact incremental update used when a conversation context already exists.
    #[serde(default)]
    delta_prompt: Option<String>,
    /// Anthropic only: request `thinking: {"type":"disabled"}` to avoid reasoning consuming the output budget.
    #[serde(default)]
    disable_thinking: Option<bool>,
    #[serde(default)]
    temperature: Option<f32>,
    #[serde(default)]
    max_tokens: Option<u32>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AiChatResponse {
    content: String,
    model: Option<String>,
    prompt_tokens: Option<u64>,
    completion_tokens: Option<u64>,
    context_used: bool,
    context_turns: u32,
}

// ---------- JVM Tuner: per-JVM AI session context (ephemeral, cleaned on exit) ----------

const AI_CONTEXT_MAX_TURNS: usize = 4;
const AI_CONTEXT_MAX_CHARS: usize = 6000;
const AI_CONTEXT_MAX_SESSIONS: usize = 16;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct AiContextTurn {
    assistant: String,
    #[serde(default)]
    used_delta: bool,
    created_at: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct AiContextSession {
    pid: u32,
    #[serde(default)]
    process_name: String,
    fingerprint: String,
    turns: Vec<AiContextTurn>,
    created_at: u64,
    updated_at: u64,
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Disk-backed, in-memory-cached AI conversation contexts, one session per JVM PID.
/// The whole directory is removed when the app exits, and also at startup to purge
/// leftovers from an earlier crashed run.
#[derive(Clone)]
struct AiContextStore {
    dir: PathBuf,
    sessions: Arc<Mutex<HashMap<u32, AiContextSession>>>,
}

impl AiContextStore {
    fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn session_path(&self, pid: u32) -> PathBuf {
        self.dir.join(format!("pid-{pid}.json"))
    }

    fn lock_sessions(&self) -> std::sync::MutexGuard<'_, HashMap<u32, AiContextSession>> {
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Remove all cached contexts from memory and disk.
    fn reset_all(&self) {
        self.lock_sessions().clear();
        let _ = std::fs::remove_dir_all(&self.dir);
    }

    fn load(&self, pid: u32) -> Option<AiContextSession> {
        if let Some(existing) = self.lock_sessions().get(&pid).cloned() {
            return Some(existing);
        }
        let text = std::fs::read_to_string(self.session_path(pid)).ok()?;
        let session: AiContextSession = serde_json::from_str(&text).ok()?;
        if session.pid != pid {
            return None;
        }
        self.lock_sessions().insert(pid, session.clone());
        Some(session)
    }

    fn persist(&self, session: &AiContextSession) {
        if std::fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        if let Ok(text) = serde_json::to_string(session) {
            let _ = std::fs::write(self.session_path(session.pid), text.as_bytes());
        }
    }

    fn record_turn(
        &self,
        pid: u32,
        process_name: Option<&str>,
        fingerprint: &str,
        assistant: &str,
        used_delta: bool,
    ) -> u32 {
        let now = unix_seconds();
        let (snapshot, evicted) = {
            let mut sessions = self.lock_sessions();
            let entry = sessions.entry(pid).or_insert_with(|| AiContextSession {
                pid,
                process_name: String::new(),
                fingerprint: fingerprint.to_string(),
                turns: Vec::new(),
                created_at: now,
                updated_at: now,
            });
            if entry.fingerprint != fingerprint {
                entry.fingerprint = fingerprint.to_string();
                entry.turns.clear();
                entry.created_at = now;
            }
            if let Some(name) = process_name {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    entry.process_name = truncate_chars(trimmed, 160);
                }
            }
            entry.turns.push(AiContextTurn {
                assistant: truncate_chars(assistant, AI_CONTEXT_MAX_CHARS),
                used_delta,
                created_at: now,
            });
            if entry.turns.len() > AI_CONTEXT_MAX_TURNS {
                let excess = entry.turns.len() - AI_CONTEXT_MAX_TURNS;
                entry.turns.drain(0..excess);
            }
            entry.updated_at = now;
            let snapshot = entry.clone();
            let mut evicted: Vec<u32> = Vec::new();
            if sessions.len() > AI_CONTEXT_MAX_SESSIONS {
                let remove_count = sessions.len() - AI_CONTEXT_MAX_SESSIONS;
                let mut others: Vec<(u32, u64)> = sessions
                    .iter()
                    .filter(|(id, _)| **id != pid)
                    .map(|(id, session)| (*id, session.updated_at))
                    .collect();
                others.sort_by_key(|(_, updated)| *updated);
                for (id, _) in others.into_iter().take(remove_count) {
                    sessions.remove(&id);
                    evicted.push(id);
                }
            }
            (snapshot, evicted)
        };
        for id in evicted {
            let _ = std::fs::remove_file(self.session_path(id));
        }
        self.persist(&snapshot);
        snapshot.turns.len() as u32
    }
}

fn ai_context_carrier(pid: Option<u32>, process_name: Option<&str>) -> String {
    let who = match (pid, process_name.map(str::trim).filter(|v| !v.is_empty())) {
        (Some(pid), Some(name)) => format!("PID {}（{}）", pid, truncate_chars(name, 80)),
        (Some(pid), None) => format!("PID {}", pid),
        _ => "当前 JVM 进程".to_string(),
    };
    format!(
        "这是同一 JVM 进程（{who}）上一次 AI 分析会话的上下文。请延续该会话，结合下一条增量分析数据更新结论；若关键指标和风险没有变化，请保持结论稳定，只说明变化点。"
    )
}

/// Normalize an OpenAI-compatible base URL into a chat completions endpoint.
/// Accepts e.g. `https://api.openai.com/v1`, `https://api.deepseek.com` or a full
/// `.../chat/completions` URL.
fn normalize_chat_endpoint(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请先在「AI 设置」中填写 API 地址（OpenAI 兼容）".to_string());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("API 地址需要以 http:// 或 https:// 开头".to_string());
    }
    if trimmed.ends_with("/chat/completions") {
        return Ok(trimmed.to_string());
    }
    Ok(format!("{trimmed}/chat/completions"))
}

fn resolve_ai_protocol(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("anthropic") | Some("anthropic-messages") | Some("messages") => "anthropic",
        _ => "openai",
    }
}

/// Normalize an Anthropic-compatible base URL into a Messages endpoint.
/// Accepts e.g. `https://api.anthropic.com`, `https://api.anthropic.com/v1` or a full
/// `.../v1/messages` URL.
fn normalize_anthropic_endpoint(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请先在「AI 设置」中填写 API 地址（Anthropic Messages）".to_string());
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("API 地址需要以 http:// 或 https:// 开头".to_string());
    }
    if trimmed.ends_with("/messages") {
        return Ok(trimmed.to_string());
    }
    if trimmed.ends_with("/v1") {
        return Ok(format!("{trimmed}/messages"));
    }
    Ok(format!("{trimmed}/v1/messages"))
}

fn anthropic_has_thinking(json: &serde_json::Value) -> bool {
    json.get("content")
        .and_then(|v| v.as_array())
        .map(|blocks| {
            blocks.iter().any(|block| {
                let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                kind == "thinking" || kind == "redacted_thinking" || block.get("thinking").is_some()
            })
        })
        .unwrap_or(false)
}

fn ai_error_detail(text: &str) -> String {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| {
                    e.get("message")
                        .and_then(|m| m.as_str())
                        .map(|s| s.to_string())
                        .or_else(|| e.as_str().map(|s| s.to_string()))
                })
        })
        .unwrap_or_else(|| trim_snippet(text.trim(), 600))
}

/// Explain why an Anthropic Messages response produced no text block.
fn anthropic_missing_text_message(json: &serde_json::Value, max_tokens: u32, raw: &str) -> String {
    let stop_reason = json
        .get("stop_reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let has_thinking = anthropic_has_thinking(json);
    let snippet = trim_snippet(raw.trim(), 300);
    if has_thinking && stop_reason == "max_tokens" {
        return format!(
            "Anthropic 响应只返回了 thinking 思考内容，没有正式回答（stop_reason=max_tokens，max_tokens={max_tokens}）。模型把输出额度全部用于深度思考，请调大 max_tokens、在「AI 设置」中勾选「关闭深度思考」，或改用非推理模型后重试。原始响应：{snippet}"
        );
    }
    if stop_reason == "max_tokens" {
        return format!(
            "Anthropic 响应达到 max_tokens={max_tokens} 上限被截断，缺少完整 text 内容（stop_reason=max_tokens）。请调大 max_tokens 后重试。原始响应：{snippet}"
        );
    }
    let stop = if stop_reason.is_empty() { "unknown" } else { stop_reason };
    format!(
        "Anthropic 响应缺少 content[].text（stop_reason={stop}）：{snippet}"
    )
}

/// Extract text from an Anthropic Messages response (`content` array of blocks).
fn extract_anthropic_content(json: &serde_json::Value) -> Option<String> {
    let content = json.get("content")?;
    match content {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(blocks) => {
            let mut out = String::new();
            for block in blocks {
                let is_text = block
                    .get("type")
                    .and_then(|v| v.as_str())
                    .map(|t| t == "text")
                    .unwrap_or(true);
                if !is_text {
                    continue;
                }
                if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                    out.push_str(text);
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        _ => None,
    }
}

fn extract_chat_content(json: &serde_json::Value) -> Option<String> {
    let message = json.get("choices")?.get(0)?.get("message")?;
    let content = message.get("content")?;
    match content {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(parts) => {
            let mut out = String::new();
            for part in parts {
                if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                    out.push_str(text);
                } else if let Some(text) = part.as_str() {
                    out.push_str(text);
                }
            }
            Some(out)
        }
        _ => None,
    }
}

fn trim_snippet(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        out.push('…');
    }
    out
}

#[cfg(test)]
fn ai_chat_blocking(req: AiChatRequest) -> Result<AiChatResponse, String> {
    ai_chat_blocking_with_context(req, None)
}

fn ai_chat_blocking_with_context(
    req: AiChatRequest,
    store: Option<&AiContextStore>,
) -> Result<AiChatResponse, String> {
    let protocol = resolve_ai_protocol(req.protocol.as_deref());
    let endpoint = if protocol == "anthropic" {
        normalize_anthropic_endpoint(&req.base_url)?
    } else {
        normalize_chat_endpoint(&req.base_url)?
    };
    let model = req.model.trim().to_string();
    if model.is_empty() {
        return Err("请先在「AI 设置」中填写模型名".to_string());
    }
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(120_000).clamp(5_000, 300_000));
    let client = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("初始化 AI HTTP 客户端失败：{e}"))?;

    let api_key = req.api_key.trim();
    let anthropic_max_tokens = req.max_tokens.unwrap_or(8192);
    let fingerprint = format!("{protocol}|{endpoint}|{model}");
    let stored_session = match (store, req.context_pid) {
        (Some(store), Some(pid)) => store
            .load(pid)
            .filter(|session| session.fingerprint == fingerprint),
        _ => None,
    };
    let previous_assistant = stored_session
        .as_ref()
        .and_then(|session| session.turns.last())
        .map(|turn| turn.assistant.clone());
    let delta_prompt = req
        .delta_prompt
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let context_used = previous_assistant.is_some() && delta_prompt.is_some();
    let new_user_prompt = if context_used {
        delta_prompt.unwrap_or(req.user_prompt.as_str()).to_string()
    } else {
        req.user_prompt.clone()
    };
    let mut history_messages: Vec<serde_json::Value> = Vec::new();
    if context_used {
        if let Some(previous) = &previous_assistant {
            history_messages.push(serde_json::json!({
                "role": "user",
                "content": ai_context_carrier(req.context_pid, req.process_name.as_deref())
            }));
            history_messages.push(serde_json::json!({
                "role": "assistant",
                "content": previous
            }));
        }
    }
    let (content, model_name, prompt_tokens, completion_tokens) = if protocol == "anthropic" {
        // Anthropic Messages API: system is a top-level field, max_tokens is required.
        let mut messages = history_messages.clone();
        messages.push(serde_json::json!({ "role": "user", "content": new_user_prompt }));
        let mut attempt_max_tokens = anthropic_max_tokens;
        let mut request_disable_thinking = req.disable_thinking.unwrap_or(false);
        let mut thinking_fallback_done = false;
        let mut attempt = 0u32;
        const MAX_ANTHROPIC_TOKENS: u32 = 32768;
        loop {
            attempt += 1;
            let mut body = serde_json::json!({
                "model": model,
                "max_tokens": attempt_max_tokens,
                "system": req.system_prompt,
                "messages": messages,
                "temperature": req.temperature.unwrap_or(0.2),
                "stream": false
            });
            if request_disable_thinking {
                body["thinking"] = serde_json::json!({ "type": "disabled" });
            }
            let mut builder = client
                .post(&endpoint)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            if !api_key.is_empty() {
                builder = builder.header("x-api-key", api_key);
            }
            let response = builder.send().map_err(|e| {
                if e.is_timeout() {
                    "AI 请求超时：请检查网络、API 地址或调大超时时间".to_string()
                } else if e.is_connect() {
                    format!("无法连接 AI 接口（{endpoint}）：{e}")
                } else {
                    format!("AI 请求失败：{e}")
                }
            })?;
            let status = response.status();
            let text = response.text().map_err(|e| format!("读取 AI 响应失败：{e}"))?;
            if !status.is_success() {
                if status.as_u16() == 400 && request_disable_thinking && !thinking_fallback_done && attempt < 4 {
                    // Some Anthropic-compatible gateways reject the `thinking` field; retry without it once.
                    request_disable_thinking = false;
                    thinking_fallback_done = true;
                    continue;
                }
                return Err(format!(
                    "AI 接口返回 HTTP {}：{}",
                    status.as_u16(),
                    ai_error_detail(&text)
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text)
                .map_err(|e| format!("AI 返回非 JSON 响应：{e}（{}）", trim_snippet(text.trim(), 200)))?;
            if let Some(text_content) = extract_anthropic_content(&json) {
                let model_name = json.get("model").and_then(|v| v.as_str()).map(|s| s.to_string());
                let prompt_tokens = json.pointer("/usage/input_tokens").and_then(|v| v.as_u64());
                let completion_tokens = json.pointer("/usage/output_tokens").and_then(|v| v.as_u64());
                break (text_content, model_name, prompt_tokens, completion_tokens);
            }
            let stop_reason = json.get("stop_reason").and_then(|v| v.as_str()).unwrap_or("");
            let thinking_only = anthropic_has_thinking(&json);
            if stop_reason == "max_tokens" && attempt_max_tokens < MAX_ANTHROPIC_TOKENS && attempt < 4 {
                attempt_max_tokens = (attempt_max_tokens.saturating_mul(2)).min(MAX_ANTHROPIC_TOKENS);
                if thinking_only && !thinking_fallback_done {
                    request_disable_thinking = true;
                }
                continue;
            }
            return Err(anthropic_missing_text_message(&json, attempt_max_tokens, &text));
        }
    } else {
        let mut messages = vec![serde_json::json!({ "role": "system", "content": req.system_prompt })];
        messages.extend(history_messages.clone());
        messages.push(serde_json::json!({ "role": "user", "content": new_user_prompt }));
        let mut body = serde_json::json!({
            "model": model,
            "messages": messages,
            "temperature": req.temperature.unwrap_or(0.2),
            "stream": false
        });
        if let Some(max_tokens) = req.max_tokens {
            body["max_tokens"] = serde_json::json!(max_tokens);
        }
        let mut builder = client.post(&endpoint).json(&body);
        if !api_key.is_empty() {
            builder = builder.bearer_auth(api_key);
        }
        let response = builder.send().map_err(|e| {
            if e.is_timeout() {
                "AI 请求超时：请检查网络、API 地址或调大超时时间".to_string()
            } else if e.is_connect() {
                format!("无法连接 AI 接口（{endpoint}）：{e}")
            } else {
                format!("AI 请求失败：{e}")
            }
        })?;
        let status = response.status();
        let text = response.text().map_err(|e| format!("读取 AI 响应失败：{e}"))?;
        if !status.is_success() {
            return Err(format!(
                "AI 接口返回 HTTP {}：{}",
                status.as_u16(),
                ai_error_detail(&text)
            ));
        }
        let json: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| format!("AI 返回非 JSON 响应：{e}（{}）", trim_snippet(text.trim(), 200)))?;
        let content = extract_chat_content(&json).ok_or_else(|| {
            format!(
                "AI 响应缺少 choices[0].message.content：{}",
                trim_snippet(text.trim(), 300)
            )
        })?;
        let model_name = json.get("model").and_then(|v| v.as_str()).map(|s| s.to_string());
        let prompt_tokens = json.pointer("/usage/prompt_tokens").and_then(|v| v.as_u64());
        let completion_tokens = json.pointer("/usage/completion_tokens").and_then(|v| v.as_u64());
        (content, model_name, prompt_tokens, completion_tokens)
    };
    let context_turns = match (store, req.context_pid) {
        (Some(store), Some(pid)) => store.record_turn(
            pid,
            req.process_name.as_deref(),
            &fingerprint,
            &content,
            context_used,
        ),
        _ => 0,
    };
    Ok(AiChatResponse {
        content,
        model: model_name,
        prompt_tokens,
        completion_tokens,
        context_used,
        context_turns,
    })
}

#[tauri::command]
async fn ai_chat(
    req: AiChatRequest,
    state: tauri::State<'_, AiContextStore>,
) -> Result<AiChatResponse, String> {
    let store = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || ai_chat_blocking_with_context(req, Some(&store)))
        .await
        .map_err(|e| format!("内部任务失败：{e}"))?
}

// ---------- JVM Tuner: 报告导出 ----------

fn safe_report_filename(raw: &str) -> String {
    let mut name: String = raw
        .chars()
        .map(|c| match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '.' | '-' | '_' => c,
            _ => '_',
        })
        .collect();
    while name.starts_with('.') {
        name.remove(0);
    }
    if name.is_empty() {
        name = "jvm-tuning-report.md".to_string();
    }
    if !(name.ends_with(".md") || name.ends_with(".json")) {
        name.push_str(".md");
    }
    name
}

#[tauri::command]
fn save_report(app: tauri::AppHandle, filename: String, content: String) -> Result<String, String> {
    let dir = strip_verbatim_prefix(
        &app.path()
            .app_data_dir()
            .map_err(|e| format!("无法解析应用数据目录：{e}"))?
            .join("reports"),
    );
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("无法创建报告目录 {}：{e}", dir.display()))?;
    let path = dir.join(safe_report_filename(&filename));
    std::fs::write(&path, content.as_bytes())
        .map_err(|e| format!("写入报告失败 {}：{e}", path.display()))?;
    Ok(path.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(AttachManager::default());
    #[cfg(desktop)]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_state_flags(StateFlags::SIZE | StateFlags::MAXIMIZED)
            .build(),
    );
    let app = builder
        .setup(|app| {
            let dir = app
                .path()
                .app_cache_dir()
                .map(|base| strip_verbatim_prefix(&base.join("ai-context")))
                .unwrap_or_else(|_| std::env::temp_dir().join("jvm-tuner-ai-context"));
            let store = AiContextStore::new(dir);
            // Purge context files left behind by a previous run that did not exit cleanly.
            store.reset_all();
            app.manage(store);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            arthas_post,
            arthas_get_artifact,
            save_download,
            list_java_processes,
            attach_jvm,
            detach_jvm,
            shutdown_app,
            sync_overlay_windows,
            close_overlay_window,
            set_overlay_click_through,
            start_overlay_drag,
            resize_overlay,
            ai_chat,
            save_report
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let attach = window.app_handle().state::<AttachManager>();
                stop_managed(attach.inner());
                let contexts = window.app_handle().state::<AiContextStore>();
                contexts.inner().reset_all();
                if window.label() == "main" {
                    let handle = window.app_handle();
                    for label in overlay_labels(handle) {
                        close_overlay_by_label(handle, &label);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building JVM Tuner");
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AttachManager>();
            stop_managed(state.inner());
            let contexts = app_handle.state::<AiContextStore>();
            contexts.inner().reset_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn parses_base_urls() {
        let p = parse_base_url("http://127.0.0.1:8563").unwrap();
        assert_eq!(p.authority, "127.0.0.1:8563");
        assert_eq!(p.address, "127.0.0.1:8563");
        assert_eq!(p.path, "/api");

        let p = parse_base_url("http://localhost:8563/base/").unwrap();
        assert_eq!(p.address, "localhost:8563");
        assert_eq!(p.path, "/base/api");

        let p = parse_base_url("http://localhost").unwrap();
        assert_eq!(p.address, "localhost:80");

        assert!(parse_base_url("https://127.0.0.1:8563").is_err());
        assert!(parse_base_url("http://127.0.0.1:notaport").is_err());
    }

    #[test]
    fn reads_content_length_response() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\nhello world";
        let mut reader = BufReader::new(Cursor::new(&raw[..]));
        let (status, body) = read_http_response(&mut reader).unwrap();
        assert_eq!(status, 200);
        assert_eq!(String::from_utf8(body).unwrap(), "hello world");
    }

    #[test]
    fn reads_chunked_response() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let mut reader = BufReader::new(Cursor::new(&raw[..]));
        let (status, body) = read_http_response(&mut reader).unwrap();
        assert_eq!(status, 200);
        assert_eq!(String::from_utf8(body).unwrap(), "hello world");
    }

    #[test]
    fn keeps_non_2xx_status_and_body() {
        let raw = b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 4\r\n\r\ndeny";
        let mut reader = BufReader::new(Cursor::new(&raw[..]));
        let (status, body) = read_http_response(&mut reader).unwrap();
        assert_eq!(status, 401);
        assert_eq!(String::from_utf8(body).unwrap(), "deny");
    }

    #[test]
    fn reads_until_eof_without_length() {
        let raw = b"HTTP/1.0 200 OK\r\n\r\nstream body";
        let mut reader = BufReader::new(Cursor::new(&raw[..]));
        let (status, body) = read_http_response(&mut reader).unwrap();
        assert_eq!(status, 200);
        assert_eq!(String::from_utf8(body).unwrap(), "stream body");
    }

    #[test]
    fn parses_jps_output_and_filters_tooling() {
        let sample = "35200 E:\\work\\demo-app.jar --server.port=8080\n28280 jdk.jcmd/sun.tools.jps.Jps -lm\n17496 com.intellij.idea.Main\n999   \n5555 E:\\tools\\arthas-boot.jar --attach-only --http-port 8563 35200\n7777 com.example.App -Xmx1g --flag=value\n8888 E:\\my tools\\demo app.jar --server.port=9090 --flag";
        let list = parse_jps_output(sample);
        assert_eq!(list.len(), 5);
        assert_eq!(list[0].pid, 35200);
        assert_eq!(list[0].name, "demo-app.jar");
        assert_eq!(list[0].kind, "jar");
        assert_eq!(list[0].args, "--server.port=8080");
        assert_eq!(list[1].pid, 17496);
        assert_eq!(list[1].kind, "class");
        assert_eq!(list[2].pid, 7777);
        assert_eq!(list[2].args, "-Xmx1g --flag=value");
        assert_eq!(list[3].pid, 8888);
        assert_eq!(list[3].name, "demo app.jar");
        assert_eq!(list[3].main, "E:\\my tools\\demo app.jar");
        assert_eq!(list[3].args, "--server.port=9090 --flag");
        assert_eq!(list[4].pid, 999);
        assert_eq!(list[4].kind, "unknown");
    }

    #[test]
    fn finds_boot_jar_in_resource_layout() {
        let dir = std::env::temp_dir().join(format!("arthas-studio-test-{}", std::process::id()));
        let resources = dir.join("resources");
        std::fs::create_dir_all(&resources).unwrap();
        let jar = resources.join("arthas-boot.jar");
        std::fs::write(&jar, b"test").unwrap();
        let found = find_boot_jar_beside(&dir);
        assert_eq!(found.as_deref(), Some(jar.as_path()));
        let _ = std::fs::remove_dir_all(&dir);
        // Missing resource dir still looks at sibling tools/ (no panic)
        assert!(find_boot_jar_beside(&dir).is_none());
    }

    #[test]
    fn encodes_base64_and_artifact_paths() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"hello world"), "aGVsbG8gd29ybGQ=");
        assert_eq!(validate_artifact_path("arthas-output/a.jfr").unwrap(), "a.jfr");
        assert_eq!(validate_artifact_path("arthas-output\\b.jfr").unwrap(), "b.jfr");
        assert!(validate_artifact_path("../secret").is_err());
        assert!(validate_artifact_path("arthas-output/sub/a.jfr").is_err());
        assert!(validate_artifact_path("other/a.jfr").is_err());
        assert_eq!(encode_url_path_segment("a b.jfr"), "a%20b.jfr");
    }

    #[test]
    fn parses_arthas_exec_helpers() {
        let version_body = r#"{"state":"SUCCEEDED","body":{"results":[{"type":"version","version":"4.3.6"},{"type":"status","statusCode":0}]}}"#;
        assert_eq!(version_from_exec_response(version_body).as_deref(), Some("4.3.6"));
        assert!(version_from_exec_response(r#"{"state":"FAILED"}"#).is_none());

        let session_body = r#"{"state":"SUCCEEDED","body":{"results":[{"type":"session","javaPid":35200,"sessionId":"abc"},{"type":"status","statusCode":0}]}}"#;
        assert_eq!(session_pid_from_exec_response(session_body), Some(35200));
        assert!(session_pid_from_exec_response("not json").is_none());
    }

    #[test]
    fn normalizes_chat_endpoints() {
        assert_eq!(
            normalize_chat_endpoint("https://api.openai.com/v1").unwrap(),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_endpoint("https://api.deepseek.com/").unwrap(),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            normalize_chat_endpoint("http://127.0.0.1:11434/v1/chat/completions").unwrap(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert!(normalize_chat_endpoint("").is_err());
        assert!(normalize_chat_endpoint("api.openai.com/v1").is_err());
    }

    #[test]
    fn extracts_chat_content_and_sanitizes_report_names() {
        let string_content = serde_json::json!({"choices":[{"message":{"content":"hello"}}]});
        assert_eq!(extract_chat_content(&string_content).as_deref(), Some("hello"));
        let parts_content = serde_json::json!({
            "choices":[{"message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}]
        });
        assert_eq!(extract_chat_content(&parts_content).as_deref(), Some("ab"));
        assert!(extract_chat_content(&serde_json::json!({"choices":[]})).is_none());

        assert_eq!(safe_report_filename("report-2026.md"), "report-2026.md");
        assert_eq!(safe_report_filename("../evil\\x.md"), "_evil_x.md");
        assert_eq!(safe_report_filename("my report"), "my_report.md");
        assert_eq!(safe_report_filename(""), "jvm-tuning-report.md");
    }

    #[test]
    fn ai_chat_posts_to_local_openai_compatible_server() {
        use std::net::TcpListener;
        use std::sync::{Arc, Mutex};
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let captured_clone = Arc::clone(&captured);
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let mut req: Vec<u8> = Vec::new();
            stream.set_read_timeout(Some(Duration::from_millis(800))).ok();
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        req.extend_from_slice(&buf[..n]);
                        if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&req[..pos]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                                .unwrap_or(0);
                            if req.len() >= pos + 4 + len {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            *captured_clone.lock().unwrap() = String::from_utf8_lossy(&req).into_owned();
            let body = r#"{"model":"mock-model","choices":[{"message":{"content":"{\"summary\":\"ok\"}"}}],"usage":{"prompt_tokens":12,"completion_tokens":5}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        });

        let req = AiChatRequest {
            base_url: format!("http://{}/v1", addr),
            protocol: None,
            api_key: "sk-test".to_string(),
            model: "mock-model".to_string(),
            system_prompt: "sys".to_string(),
            user_prompt: "user".to_string(),
            context_pid: None,
            process_name: None,
            delta_prompt: None,
            disable_thinking: None,
            temperature: None,
            max_tokens: Some(128),
            timeout_ms: Some(5000),
        };
        let res = ai_chat_blocking(req).unwrap();
        handle.join().unwrap();
        assert_eq!(res.content, r#"{"summary":"ok"}"#);
        assert_eq!(res.model.as_deref(), Some("mock-model"));
        assert_eq!(res.prompt_tokens, Some(12));
        assert_eq!(res.completion_tokens, Some(5));
        let text = captured.lock().unwrap().clone();
        assert!(
            text.starts_with("POST /v1/chat/completions HTTP/1.1"),
            "request line: {}",
            text.lines().next().unwrap_or("")
        );
        assert!(text.to_lowercase().contains("authorization: bearer sk-test"));
        assert!(text.contains("mock-model"));
    }

    #[test]
    fn normalizes_anthropic_endpoints_and_extracts_content() {
        assert_eq!(
            normalize_anthropic_endpoint("https://api.anthropic.com").unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            normalize_anthropic_endpoint("https://api.anthropic.com/v1/").unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            normalize_anthropic_endpoint("https://proxy.example.com/v1/messages").unwrap(),
            "https://proxy.example.com/v1/messages"
        );
        assert!(normalize_anthropic_endpoint("").is_err());
        assert!(normalize_anthropic_endpoint("api.anthropic.com").is_err());
        assert_eq!(resolve_ai_protocol(None), "openai");
        assert_eq!(resolve_ai_protocol(Some("OpenAI")), "openai");
        assert_eq!(resolve_ai_protocol(Some("anthropic")), "anthropic");
        assert_eq!(resolve_ai_protocol(Some(" Anthropic-Messages ")), "anthropic");

        let json = serde_json::json!({
            "content": [
                {"type": "thinking", "thinking": "..."},
                {"type": "text", "text": "hello "},
                {"type": "text", "text": "world"}
            ],
            "usage": {"input_tokens": 5, "output_tokens": 7}
        });
        assert_eq!(extract_anthropic_content(&json).as_deref(), Some("hello world"));
        assert!(extract_anthropic_content(&serde_json::json!({"content": []})).is_none());

        let thinking_only = serde_json::json!({
            "stop_reason": "max_tokens",
            "content": [
                {"type": "thinking", "thinking": "Let me analyze...", "signature": "sig"}
            ]
        });
        assert!(extract_anthropic_content(&thinking_only).is_none());
        let msg = anthropic_missing_text_message(&thinking_only, 8192, &thinking_only.to_string());
        assert!(msg.contains("thinking"), "message should mention thinking: {msg}");
        assert!(msg.contains("stop_reason=max_tokens"), "message should mention stop_reason: {msg}");
        assert!(msg.contains("8192"), "message should include max_tokens: {msg}");
        let truncated = serde_json::json!({
            "stop_reason": "max_tokens",
            "content": [{"type": "text", "text": ""}]
        });
        let msg = anthropic_missing_text_message(&truncated, 2000, "{}");
        assert!(msg.contains("被截断"), "truncated message: {msg}");
        let plain = serde_json::json!({"stop_reason": "end_turn", "content": []});
        let msg = anthropic_missing_text_message(&plain, 8192, "{}");
        assert!(msg.contains("缺少 content[].text") && msg.contains("end_turn"), "plain message: {msg}");
    }

    #[test]
    fn ai_context_store_isolates_pids_and_cleans_up() {
        let dir = std::env::temp_dir().join(format!("jvm-tuner-ctx-test-{}", std::process::id()));
        let store = AiContextStore::new(dir.clone());
        store.reset_all();
        let fp = "openai|http://127.0.0.1/v1/chat/completions|mock-model";

        assert_eq!(store.record_turn(100, Some("AppA"), fp, "answer-a", false), 1);
        assert_eq!(store.record_turn(200, Some("AppB"), fp, "answer-b", false), 1);
        assert_eq!(store.load(100).unwrap().turns[0].assistant, "answer-a");
        assert_eq!(store.load(200).unwrap().turns[0].assistant, "answer-b");
        assert_eq!(store.load(100).unwrap().process_name, "AppA");

        assert_eq!(store.record_turn(100, None, fp, "answer-a2", true), 2);
        let session = store.load(100).unwrap();
        assert_eq!(session.turns.last().unwrap().assistant, "answer-a2");
        assert!(session.turns.last().unwrap().used_delta);
        assert!(store.session_path(100).exists());
        assert!(store.session_path(200).exists());

        // Turn history is capped so a long session cannot grow its context file unboundedly.
        for i in 0..6 {
            store.record_turn(100, None, fp, &format!("turn-{i}"), true);
        }
        assert_eq!(store.load(100).unwrap().turns.len(), AI_CONTEXT_MAX_TURNS);
        assert_eq!(store.load(100).unwrap().turns.last().unwrap().assistant, "turn-5");

        // Changing protocol/endpoint/model resets that PID's session.
        assert_eq!(store.record_turn(100, None, "anthropic|http://other|m2", "fresh", false), 1);
        assert_eq!(store.load(100).unwrap().turns[0].assistant, "fresh");

        store.reset_all();
        assert!(!dir.exists());
        assert!(store.load(100).is_none());
    }

    #[test]
    fn ai_chat_anthropic_posts_messages_to_local_server() {
        use std::net::TcpListener;
        use std::sync::{Arc, Mutex};
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let captured_clone = Arc::clone(&captured);
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 8192];
            let mut req: Vec<u8> = Vec::new();
            stream.set_read_timeout(Some(Duration::from_millis(800))).ok();
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        req.extend_from_slice(&buf[..n]);
                        if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&req[..pos]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                                .unwrap_or(0);
                            if req.len() >= pos + 4 + len {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            *captured_clone.lock().unwrap() = String::from_utf8_lossy(&req).into_owned();
            let payload = serde_json::json!({
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "claude-mock",
                "content": [{ "type": "text", "text": r#"{"summary":"anthropic ok","findings":[]}"# }],
                "usage": { "input_tokens": 21, "output_tokens": 8 }
            });
            let body = serde_json::to_string(&payload).unwrap();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        });

        let req = AiChatRequest {
            // No /v1 suffix on purpose: normalization must append /v1/messages.
            base_url: format!("http://{}", addr),
            protocol: Some("anthropic".to_string()),
            api_key: "sk-ant-test".to_string(),
            model: "claude-mock".to_string(),
            system_prompt: "sys prompt".to_string(),
            user_prompt: "user prompt".to_string(),
            context_pid: None,
            process_name: None,
            delta_prompt: None,
            disable_thinking: None,
            temperature: None,
            max_tokens: Some(128),
            timeout_ms: Some(5000),
        };
        let res = ai_chat_blocking(req).unwrap();
        handle.join().unwrap();
        assert_eq!(res.content, r#"{"summary":"anthropic ok","findings":[]}"#);
        assert_eq!(res.model.as_deref(), Some("claude-mock"));
        assert_eq!(res.prompt_tokens, Some(21));
        assert_eq!(res.completion_tokens, Some(8));
        let text = captured.lock().unwrap().clone();
        assert!(
            text.starts_with("POST /v1/messages HTTP/1.1"),
            "request line: {}",
            text.lines().next().unwrap_or("")
        );
        let lower = text.to_lowercase();
        assert!(lower.contains("x-api-key: sk-ant-test"), "missing x-api-key header");
        assert!(lower.contains("anthropic-version: 2023-06-01"), "missing anthropic-version header");
        assert!(!lower.contains("authorization: bearer"), "anthropic request must not use bearer auth");
        assert!(text.contains("\"system\":\"sys prompt\""), "system must be top-level");
        assert!(text.contains("\"max_tokens\":128"), "max_tokens must be sent");
        assert!(text.contains("\"role\":\"user\"") && text.contains("user prompt"));
    }

    #[test]
    fn ai_chat_anthropic_retries_when_thinking_exhausts_max_tokens() {
        use std::net::TcpListener;
        use std::sync::{Arc, Mutex};
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        let handle = thread::spawn(move || {
            for index in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 8192];
                let mut req: Vec<u8> = Vec::new();
                stream.set_read_timeout(Some(Duration::from_millis(800))).ok();
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            req.extend_from_slice(&buf[..n]);
                            if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&req[..pos]).to_lowercase();
                                let len = head
                                    .lines()
                                    .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                                    .unwrap_or(0);
                                if req.len() >= pos + 4 + len {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                captured_clone.lock().unwrap().push(String::from_utf8_lossy(&req).into_owned());
                let payload = if index == 0 {
                    serde_json::json!({
                        "id": "msg_think",
                        "type": "message",
                        "role": "assistant",
                        "model": "xing4.1-preview",
                        "stop_reason": "max_tokens",
                        "content": [{ "type": "thinking", "signature": "sig", "thinking": "Let me analyze..." }],
                        "usage": { "input_tokens": 30, "output_tokens": 128 }
                    })
                } else {
                    serde_json::json!({
                        "id": "msg_answer",
                        "type": "message",
                        "role": "assistant",
                        "model": "xing4.1-preview",
                        "stop_reason": "end_turn",
                        "content": [{ "type": "text", "text": r#"{"summary":"retried ok","findings":[]}"# }],
                        "usage": { "input_tokens": 31, "output_tokens": 12 }
                    })
                };
                let body = serde_json::to_string(&payload).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let req = AiChatRequest {
            base_url: format!("http://{}", addr),
            protocol: Some("anthropic".to_string()),
            api_key: "sk-ant-test".to_string(),
            model: "xing4.1-preview".to_string(),
            system_prompt: "sys prompt".to_string(),
            user_prompt: "user prompt".to_string(),
            context_pid: None,
            process_name: None,
            delta_prompt: None,
            disable_thinking: None,
            temperature: None,
            max_tokens: Some(128),
            timeout_ms: Some(5000),
        };
        let res = ai_chat_blocking(req).unwrap();
        handle.join().unwrap();
        assert_eq!(res.content, r#"{"summary":"retried ok","findings":[]}"#);
        assert_eq!(res.model.as_deref(), Some("xing4.1-preview"));
        assert_eq!(res.prompt_tokens, Some(31));
        assert_eq!(res.completion_tokens, Some(12));
        let requests = captured.lock().unwrap().clone();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].contains("\"max_tokens\":128"));
        assert!(!requests[0].contains("\"thinking\":{\"type\":\"disabled\"}"));
        assert!(requests[1].contains("\"max_tokens\":256"), "retry should double max_tokens");
        assert!(
            requests[1].contains("\"thinking\":{\"type\":\"disabled\"}"),
            "retry should ask to disable thinking"
        );
    }
}
