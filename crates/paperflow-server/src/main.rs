mod http;
mod json;
mod news;
mod push;
mod shell;

use http::{
    gzip_bytes, is_compressible_mime, mime_for_path, parse_byte_range, read_request, Request,
    Response,
};
use shell::{build_standalone_shell, RustShell, APP_CSS, APP_JS, MOTION_JS};
use json::Json;
use news::{
    default_sources_json, extract_host, extract_html_title, extract_meta_content,
    fetch_all_news_items, http_get_image_with_ct, http_get_text, is_blocked_host, now_ms,
    parse_rss_or_atom, trim_chars, NEWS_MAX_AGE_MS, NEWS_REFRESH_INTERVAL_MS,
};

use std::collections::HashMap;
use std::env;
use std::fs;
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::SystemTime;

const MAX_CACHE_PREVIEW: usize = 200;
const MAX_CACHE_IMAGES: usize = 64;

struct CachedFile {
    mtime: u64,
    mime: &'static str,
    raw: Vec<u8>,
    gz: Option<Vec<u8>>,
}

struct NewsState {
    items: Vec<Json>,
    grounding: Vec<Json>,
    last_updated: i64,
    refreshing: bool,
}

struct AppState {
    root_dir: PathBuf,
    channels_db: RwLock<Json>,
    custom_sources: RwLock<Vec<Json>>,
    news_profiles: RwLock<Json>,
    push_subs: RwLock<Vec<Json>>,
    news_state: RwLock<NewsState>,
    link_cache: RwLock<HashMap<String, (i64, Json)>>,
    image_cache: RwLock<HashMap<String, (i64, String, Vec<u8>)>>,
    file_cache: RwLock<HashMap<String, CachedFile>>,
    snapshots: RwLock<HashMap<String, (String, Vec<u8>)>>,
    board_cache: RwLock<Vec<Json>>,
    shell: RustShell,
}

impl AppState {
    fn new(root_dir: PathBuf) -> Self {
        let channels_db = load_json_file(&root_dir.join("public_channels_db.json"))
            .unwrap_or_else(default_channels_db);
        let custom_sources = load_json_file(&root_dir.join("custom_news_sources.json"))
            .and_then(|j| j.as_arr().map(|a| a.to_vec()))
            .unwrap_or_default();
        let news_profiles =
            load_json_file(&root_dir.join("user_news_profiles.json")).unwrap_or_else(Json::obj);
        let push_subs = load_json_file(&root_dir.join("push_subscriptions.json"))
            .and_then(|j| j.as_arr().map(|a| a.to_vec()))
            .unwrap_or_default();

        Self {
            root_dir,
            channels_db: RwLock::new(channels_db),
            custom_sources: RwLock::new(custom_sources),
            news_profiles: RwLock::new(news_profiles),
            push_subs: RwLock::new(push_subs),
            news_state: RwLock::new(NewsState {
                items: Vec::new(),
                grounding: Vec::new(),
                last_updated: 0,
                refreshing: false,
            }),
            link_cache: RwLock::new(HashMap::new()),
            image_cache: RwLock::new(HashMap::new()),
            file_cache: RwLock::new(HashMap::new()),
            snapshots: RwLock::new(HashMap::new()),
            board_cache: RwLock::new(Vec::new()),
            shell: RustShell::build(),
        }
    }

    fn persist_channels(&self) {
        let data = self.channels_db.read().unwrap().to_json_string();
        let _ = fs::write(self.root_dir.join("public_channels_db.json"), data);
    }

    fn persist_custom_sources(&self) {
        let data = Json::Arr(self.custom_sources.read().unwrap().clone()).to_json_string();
        let _ = fs::write(self.root_dir.join("custom_news_sources.json"), data);
    }

    fn persist_profiles(&self) {
        let data = self.news_profiles.read().unwrap().to_json_string();
        let _ = fs::write(self.root_dir.join("user_news_profiles.json"), data);
    }

    fn persist_push_subs(&self) {
        let data = Json::Arr(self.push_subs.read().unwrap().clone()).to_json_string();
        let _ = fs::write(self.root_dir.join("push_subscriptions.json"), data);
    }
}

fn load_json_file(path: &Path) -> Option<Json> {
    let raw = fs::read_to_string(path).ok()?;
    Json::parse(&raw).ok()
}

fn default_channels_db() -> Json {
    let mut db = Json::obj();
    db.set("channels", Json::arr());
    db.set("userFollows", Json::obj());
    db.set("postVotes", Json::obj());
    db.set("postChannels", Json::obj());
    db.set("channelPosts", Json::arr());
    db.set("postPolls", Json::obj());
    db.set("postGalleries", Json::obj());
    db.set("postLinkPreviews", Json::obj());
    db.set("activities", Json::arr());
    db
}

fn main() {
    if let Some(arg) = env::args().nth(1) {
        match arg.as_str() {
            "--emit-shell" => {
                print!("{}", build_standalone_shell());
                return;
            }
            "--emit-js" => {
                print!("{}", APP_JS);
                return;
            }
            "--emit-css" => {
                print!("{}", APP_CSS);
                return;
            }
            "--emit-motion" => {
                print!("{}", MOTION_JS);
                return;
            }
            "--check" => {
                let shell = build_standalone_shell();
                assert!(!shell.is_empty() && !APP_CSS.is_empty() && !APP_JS.is_empty() && !MOTION_JS.is_empty());
                println!(
                    "OK: rust-shell={} bytes (css={}, js={}, motion={})",
                    shell.len(),
                    APP_CSS.len(),
                    APP_JS.len(),
                    MOTION_JS.len()
                );
                return;
            }
            _ => {}
        }
    }

    let port: u16 = env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .or_else(|| env::var("DEFAULT_APP_PORT").ok().and_then(|v| v.parse().ok()))
        .unwrap_or(3000);

    let root_dir = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let state = Arc::new(AppState::new(root_dir));

    // Pre-warm live RSS news cache asynchronously so server binds in <5ms
    {
        let bg = Arc::clone(&state);
        thread::spawn(move || {
            refresh_news_sync(&bg, true);
        });
    }

    let addr = format!("0.0.0.0:{}", port);
    let listener = TcpListener::bind(&addr).unwrap_or_else(|e| {
        eprintln!("Failed to bind {}: {}", addr, e);
        std::process::exit(1);
    });
    println!(
        "Paper Flow Rust Server v1.1.0 listening on http://{}",
        addr
    );

    for stream_res in listener.incoming() {
        let Ok(mut stream) = stream_res else {
            continue;
        };
        let st = Arc::clone(&state);
        thread::spawn(move || {
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(30)));
            match read_request(&stream) {
                Ok(Some(req)) => {
                    let is_head = req.method == "HEAD";
                    let res = handle_request(&st, &req);
                    let _ = res.write_to(&mut stream, is_head);
                }
                Ok(None) => {}
                Err(msg) => {
                    let res = Response::text(400, msg);
                    let _ = res.write_to(&mut stream, false);
                }
            }
        });
    }
}

fn handle_request(state: &Arc<AppState>, req: &Request) -> Response {
    let p = req.path.as_str();
    let is_api = p.starts_with("/api/");

    if req.method == "OPTIONS" && is_api {
        return Response::empty(204).with_cors();
    }

    let resp = dispatch_route(state, req);
    if is_api {
        resp.with_cors().maybe_gzip(req.accepts_gzip())
    } else {
        resp
    }
}

fn dispatch_route(state: &Arc<AppState>, req: &Request) -> Response {
    let path = req.path.as_str();
    let method = req.method.as_str();

    // ── APP VERSION & APK DOWNLOADS ──────────────────────────────────────────
    if path == "/api/app-version" {
        let mut j = Json::obj();
        j.set("latestVersionCode", Json::int(9));
        j.set("latestVersionName", Json::str("1.1.0"));
        j.set("tag", Json::str("Updated"));
        j.set("apkUrl", Json::str("/Paper-Flow.apk?v=1.1.0"));
        j.set(
            "liveApkUrl",
            Json::str("https://ais-pre-eotzocrlczliqnkorx2spj-296724490539.asia-east1.run.app/Paper-Flow.apk?v=1.1.0"),
        );
        j.set("title", Json::str("Paper Flow v1.1.0 (Updated)"));
        j.set(
            "releaseNotes",
            Json::str("Paper Messages emoji reactions, reply quotes, edit/unsend, encrypted photos, message search & pinned chats, fixed mobile bottom nav, saved post drafts, Rust WASM markdown & hashtag filtering, compact feed density toggle, personal backup export, and smart client news fallback."),
        );
        return Response::json_str(200, j.to_json_string());
    }

    if path == "/api/sudoku-info" {
        let mut j = Json::obj();
        j.set("appName", Json::str("Obsidian Sudoku"));
        j.set("versionName", Json::str("1.0.0"));
        j.set("buildNumber", Json::int(8));
        j.set("tag", Json::str("Updated"));
        j.set("updatedAt", Json::str("2026-11-04T07:05:45Z"));
        j.set("fileSize", Json::int(24_238_267));
        j.set("apkUrl", Json::str("/Obsidian-Sudoku.apk?v=1.0.0-b8"));
        j.set(
            "githubFallbackUrl",
            Json::str("https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/Obsidian-Sudoku.apk"),
        );
        j.set(
            "releaseNotes",
            Json::str("Updated Obsidian Sudoku build with sleek animations, high-contrast grid lines, instant note-taking, and performance improvements."),
        );
        return Response::json_str(200, j.to_json_string());
    }

    if matches!(
        path,
        "/Paper-Flow.apk" | "/public/Paper-Flow.apk" | "/download/Paper-Flow.apk" | "/api/download-apk"
    ) {
        return serve_apk(
            state,
            req,
            &["Paper-Flow.apk", "public/Paper-Flow.apk"],
            "Paper-Flow.apk",
        );
    }

    if matches!(
        path,
        "/Obsidian-Sudoku.apk"
            | "/public/Obsidian-Sudoku.apk"
            | "/download/Obsidian-Sudoku.apk"
            | "/download/obsidian-sudoku-debug.apk"
            | "/api/download-sudoku-apk"
    ) {
        let resp = serve_apk(
            state,
            req,
            &[
                "Obsidian-Sudoku.apk",
                "download/Obsidian-Sudoku.apk",
                "public/Obsidian-Sudoku.apk",
            ],
            "Obsidian-Sudoku.apk",
        );
        if resp.status == 404 {
            return Response::empty(302).with_header(
                "Location",
                "https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/Obsidian-Sudoku.apk",
            );
        }
        return resp;
    }

    // ── HEALTH / ENGINE INFO ─────────────────────────────────────────────────
    if path == "/api/health" {
        let mut j = Json::obj();
        j.set("ok", Json::Bool(true));
        j.set("engine", Json::str("rust"));
        j.set("version", Json::str("1.1.0"));
        j.set("ts", Json::int(now_ms()));
        return Response::json_str(200, j.to_json_string());
    }

    // ── AI TECH NEWS ─────────────────────────────────────────────────────────
    if path == "/api/ai-tech-news" && method == "GET" {
        let force = matches!(req.query_param("refresh"), Some("1") | Some("true"));
        let raw_user = req
            .query_param("user")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let clean_user = raw_user.trim_start_matches("user_");
        let items_out = get_or_refresh_news(state, force);
        let profile = {
            let profs = state.news_profiles.read().unwrap();
            profs
                .get(&raw_user)
                .or_else(|| profs.get(clean_user))
                .cloned()
                .unwrap_or(Json::Null)
        };
        let (last_updated, grounding) = {
            let ns = state.news_state.read().unwrap();
            (ns.last_updated, ns.grounding.clone())
        };
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("updatedAt", Json::int(last_updated));
        resp.set("lastUpdated", Json::int(last_updated));
        resp.set("refreshMode", Json::str("on-open"));
        resp.set("userProfile", profile);
        resp.set("items", Json::Arr(items_out));
        resp.set("groundingSources", Json::Arr(grounding));
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/ai-tech-news/refresh" && method == "POST" {
        let items_out = get_or_refresh_news(state, true);
        let (last_updated, grounding) = {
            let ns = state.news_state.read().unwrap();
            (ns.last_updated, ns.grounding.clone())
        };
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("updatedAt", Json::int(last_updated));
        resp.set("lastUpdated", Json::int(last_updated));
        resp.set("items", Json::Arr(items_out));
        resp.set("groundingSources", Json::Arr(grounding));
        return Response::json_str(200, resp.to_json_string());
    }

    // ── DEVELOPER NEWS SOURCES ───────────────────────────────────────────────
    if path == "/api/developer/news-sources" && method == "GET" {
        let custom = state.custom_sources.read().unwrap().clone();
        let def = default_sources_json();
        let total = def.as_arr().map(|a| a.len()).unwrap_or(0) + custom.len();
        let mut j = Json::obj();
        j.set("ok", Json::Bool(true));
        j.set("defaultSources", def);
        j.set("customSources", Json::Arr(custom));
        j.set("totalCount", Json::int(total as i64));
        return Response::json_str(200, j.to_json_string());
    }

    if path == "/api/developer/news-sources" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        if !is_dev_request(req, &body) {
            return err_json(403, "Only @Marvelist can manage news sources.");
        }
        let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("Custom Feed").trim().to_string();
        let cat = body.get("categoryKey").and_then(|v| v.as_str()).unwrap_or("tech").trim().to_string();
        let topic = body.get("defaultTopic").and_then(|v| v.as_str()).unwrap_or(&name).trim().to_string();
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return err_json(400, "Valid RSS/Atom URL required.");
        }
        let id = format!("src_{}", now_ms());
        let mut entry = Json::obj();
        entry.set("id", Json::str(&id));
        entry.set("name", Json::str(&name));
        entry.set("url", Json::str(&url));
        entry.set("categoryKey", Json::str(&cat));
        entry.set("defaultTopic", Json::str(&topic));
        entry.set("addedBy", Json::str("marvelist"));
        entry.set("addedAt", Json::int(now_ms()));
        {
            let mut list = state.custom_sources.write().unwrap();
            list.push(entry.clone());
        }
        state.persist_custom_sources();
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("source", entry);
        return Response::json_str(201, resp.to_json_string());
    }

    if let Some(src_id) = path.strip_prefix("/api/developer/news-sources/") {
        if src_id == "test" && method == "POST" {
            let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
            let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
            let xml = http_get_text(url, 8, "application/rss+xml, application/atom+xml, */*", 512 * 1024);
            return match xml {
                Some(text) => {
                    let parsed = parse_rss_or_atom(&text, "Preview", "Preview", "tech", true, now_ms());
                    let mut resp = Json::obj();
                    resp.set("ok", Json::Bool(true));
                    resp.set("itemCount", Json::int(parsed.len() as i64));
                    resp.set("sample", Json::Arr(parsed.into_iter().take(3).collect()));
                    Response::json_str(200, resp.to_json_string())
                }
                None => err_json(400, "Could not reach or parse that feed URL."),
            };
        }
        if method == "DELETE" {
            let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
            if !is_dev_request(req, &body) {
                return err_json(403, "Only @Marvelist can delete news sources.");
            }
            {
                let mut list = state.custom_sources.write().unwrap();
                list.retain(|it| it.get("id").and_then(|v| v.as_str()) != Some(src_id));
            }
            state.persist_custom_sources();
            return ok_json();
        }
    }

    // ── USER NEWS PROFILES ───────────────────────────────────────────────────
    if let Some(user_key) = path.strip_prefix("/api/user-news-profile/") {
        if user_key == "analyze" && method == "POST" {
            let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
            let uk = body
                .get("userKey")
                .and_then(|v| v.as_str())
                .unwrap_or("guest")
                .trim()
                .to_ascii_lowercase();
            let mut profile = Json::obj();
            profile.set("userKey", Json::str(&uk));
            profile.set(
                "topTopics",
                body.get("topTopics").cloned().unwrap_or_else(Json::arr),
            );
            profile.set(
                "preferredKeywords",
                body.get("preferredKeywords").cloned().unwrap_or_else(Json::arr),
            );
            profile.set(
                "topicWeights",
                body.get("topicWeights").cloned().unwrap_or_else(Json::obj),
            );
            profile.set("updatedAt", Json::int(now_ms()));
            {
                let mut map = state.news_profiles.write().unwrap();
                map.set(uk, profile.clone());
            }
            state.persist_profiles();
            let mut resp = Json::obj();
            resp.set("ok", Json::Bool(true));
            resp.set("profile", profile);
            return Response::json_str(200, resp.to_json_string());
        }
        if method == "GET" {
            let uk = user_key.trim().to_ascii_lowercase();
            let clean = uk.trim_start_matches("user_");
            let prof = {
                let map = state.news_profiles.read().unwrap();
                map.get(&uk).or_else(|| map.get(clean)).cloned().unwrap_or(Json::Null)
            };
            let mut resp = Json::obj();
            resp.set("ok", Json::Bool(true));
            resp.set("profile", prof);
            return Response::json_str(200, resp.to_json_string());
        }
    }

    // ── PUBLIC CHANNELS, FOLLOWS, VOTES, POLLS & ACTIVITY ────────────────────
    if path == "/api/channels" && method == "GET" {
        let actor = req
            .query_param("user")
            .or_else(|| req.query_param("actor"))
            .unwrap_or("");
        let payload = build_channels_payload(state, actor);
        return Response::json_str(200, payload.to_json_string())
            .with_header("Cache-Control", "no-store");
    }

    if path == "/api/channels" && method == "POST" {
        return handle_create_channel(state, req);
    }

    if let Some(rest) = path.strip_prefix("/api/channels/") {
        if let Some(slug) = rest.strip_suffix("/follow") {
            if method == "POST" {
                return handle_channel_follow(state, slug, req);
            }
        }
        if let Some(slug) = rest.strip_suffix("/posts") {
            if method == "POST" {
                return handle_channel_post(state, slug, req);
            }
        }
    }

    if let Some(rest) = path.strip_prefix("/api/users/") {
        if let Some(username) = rest.strip_suffix("/follow") {
            if method == "POST" {
                return handle_user_follow(state, username, req);
            }
        }
    }

    if let Some(rest) = path.strip_prefix("/api/posts/") {
        if let Some(post_id) = rest.strip_suffix("/vote") {
            if method == "POST" {
                return handle_post_vote(state, post_id, req);
            }
        }
        if let Some(post_id) = rest.strip_suffix("/meta") {
            if method == "POST" {
                return handle_post_meta(state, post_id, req);
            }
        }
        if let Some(post_id) = rest.strip_suffix("/poll-vote") {
            if method == "POST" {
                return handle_poll_vote(state, post_id, req);
            }
        }
    }

    if path == "/api/activity" && method == "GET" {
        let u = req
            .query_param("user")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .trim_start_matches('@')
            .to_string();
        let db = state.channels_db.read().unwrap();
        let items: Vec<Json> = db
            .get("activities")
            .and_then(|v| v.as_arr())
            .map(|arr| {
                arr.iter()
                    .filter(|a| a.get("targetUser").and_then(|v| v.as_str()) == Some(u.as_str()))
                    .take(100)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let unread = items
            .iter()
            .filter(|a| !a.get("read").and_then(|v| v.as_bool()).unwrap_or(false))
            .count();
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("items", Json::Arr(items));
        resp.set("unreadCount", Json::int(unread as i64));
        return Response::json_str(200, resp.to_json_string())
            .with_header("Cache-Control", "no-store");
    }

    if path == "/api/activity/mark-read" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let u = body
            .get("user")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .trim_start_matches('@')
            .to_string();
        let mut marked = 0i64;
        {
            let mut db = state.channels_db.write().unwrap();
            if let Some(arr) = db.get_mut("activities").and_then(|v| v.as_arr_mut()) {
                for a in arr.iter_mut() {
                    if a.get("targetUser").and_then(|v| v.as_str()) == Some(u.as_str())
                        && !a.get("read").and_then(|v| v.as_bool()).unwrap_or(false)
                    {
                        a.set("read", Json::Bool(true));
                        marked += 1;
                    }
                }
            }
        }
        if marked > 0 {
            state.persist_channels();
        }
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("marked", Json::int(marked));
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/activity/emit" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let actor_u = normalize_username(body.get("actorUsername").and_then(|v| v.as_str()).unwrap_or(""));
        if actor_u.len() < 2 {
            return err_json(401, "Sign in required.");
        }
        let act = record_activity(
            state,
            body.get("type").and_then(|v| v.as_str()).unwrap_or("mention"),
            body.get("targetUser").and_then(|v| v.as_str()).unwrap_or(""),
            body.get("actor").and_then(|v| v.as_str()).unwrap_or(&actor_u),
            &actor_u,
            body.get("channelSlug").and_then(|v| v.as_str()).unwrap_or(""),
            body.get("postId").and_then(|v| v.as_str()).unwrap_or(""),
            body.get("text").and_then(|v| v.as_str()).unwrap_or(""),
        );
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("activity", act.unwrap_or(Json::Null));
        return Response::json_str(200, resp.to_json_string());
    }

    // ── LINK PREVIEW & IMAGE PROXY (SSRF-SAFE) ───────────────────────────────
    if path == "/api/link-preview" && method == "GET" {
        return handle_link_preview(state, req);
    }

    if path == "/api/image-proxy" && method == "GET" {
        return handle_image_proxy(state, req);
    }

    // ── SHARE SNAPSHOTS ──────────────────────────────────────────────────────
    if path == "/api/share-snapshot" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let data_url = body.get("imageData").and_then(|v| v.as_str()).unwrap_or("");
        if let Some((meta, b64)) = data_url.split_once(',') {
            let ct = if meta.contains("jpeg") { "image/jpeg" } else { "image/png" };
            if let Some(bytes) = base64_decode(b64) {
                let id = format!("snap_{}.{}", now_ms(), if ct == "image/jpeg" { "jpg" } else { "png" });
                let mut snaps = state.snapshots.write().unwrap();
                if snaps.len() > 60 {
                    if let Some(k) = snaps.keys().next().cloned() {
                        snaps.remove(&k);
                    }
                }
                snaps.insert(id.clone(), (ct.to_string(), bytes));
                let mut resp = Json::obj();
                resp.set("ok", Json::Bool(true));
                resp.set("url", Json::str(format!("/api/share-snapshot/{}", id)));
                return Response::json_str(200, resp.to_json_string());
            }
        }
        return err_json(400, "Invalid snapshot payload.");
    }

    if let Some(snap_file) = path.strip_prefix("/api/share-snapshot/") {
        let snaps = state.snapshots.read().unwrap();
        if let Some((ct, bytes)) = snaps.get(snap_file) {
            return Response::new(200, bytes.clone(), ct)
                .with_header("Cache-Control", "public, max-age=3600");
        }
        return err_json(404, "Snapshot not found.");
    }

    // ── BOARD CACHE & BACKGROUND NOTIFICATIONS ───────────────────────────────
    if path == "/api/board-cache" && method == "GET" {
        let posts = state.board_cache.read().unwrap().clone();
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("posts", Json::Arr(posts));
        resp.set("updatedAt", Json::int(now_ms()));
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/developer-flows/latest" && method == "GET" {
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("flows", Json::arr());
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/background-notifications" && method == "GET" {
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("notifications", Json::arr());
        resp.set("ts", Json::int(now_ms()));
        return Response::json_str(200, resp.to_json_string());
    }

    // ── WEB PUSH (ENV-CONFIGURED ONLY — NO HARDCODED PRIVATE KEYS) ───────────
    if path == "/api/push-vapid-public-key" {
        let pk = env::var("VAPID_PUBLIC_KEY").unwrap_or_default().trim().to_string();
        let configured = push::VapidConfig::is_configured();
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(configured));
        resp.set("configured", Json::Bool(configured));
        resp.set("publicKey", Json::str(pk));
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/push-subscribe" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let Some(sub) = body.get("subscription").cloned() else {
            return err_json(400, "Invalid subscription.");
        };
        let ep = sub.get("endpoint").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if ep.is_empty() {
            return err_json(400, "Missing subscription endpoint.");
        }
        let mut entry = Json::obj();
        entry.set("subscription", sub);
        entry.set(
            "usernameLower",
            Json::str(
                body.get("usernameLower")
                    .and_then(|v| v.as_str())
                    .unwrap_or("guest")
                    .trim()
                    .to_ascii_lowercase(),
            ),
        );
        entry.set("updatedAt", Json::int(now_ms()));
        let count = {
            let mut list = state.push_subs.write().unwrap();
            list.retain(|it| {
                it.get("subscription")
                    .and_then(|s| s.get("endpoint"))
                    .and_then(|v| v.as_str())
                    != Some(ep.as_str())
            });
            list.push(entry);
            list.len()
        };
        state.persist_push_subs();
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(true));
        resp.set("count", Json::int(count as i64));
        return Response::json_str(200, resp.to_json_string());
    }

    if path == "/api/push-unsubscribe" && method == "POST" {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let ep = body.get("endpoint").and_then(|v| v.as_str()).unwrap_or("");
        {
            let mut list = state.push_subs.write().unwrap();
            list.retain(|it| {
                it.get("subscription")
                    .and_then(|s| s.get("endpoint"))
                    .and_then(|v| v.as_str())
                    != Some(ep)
            });
        }
        state.persist_push_subs();
        return ok_json();
    }

    if (path == "/api/push-notify-developer-flow" || path == "/api/push-notify-reply")
        && method == "POST"
    {
        let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
        let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("Paper Flow Update");
        let text = body.get("body").and_then(|v| v.as_str()).unwrap_or("New activity on Paper Flow.");
        let target_user = if path == "/api/push-notify-reply" {
            body.get("targetUser")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        let snapshot = state.push_subs.read().unwrap().clone();
        let (sent, expired, configured) =
            push::dispatch_to_subscribers(&snapshot, target_user.as_deref(), title, text);
        if !expired.is_empty() {
            let mut list = state.push_subs.write().unwrap();
            list.retain(|it| {
                let ep = it
                    .get("subscription")
                    .and_then(|s| s.get("endpoint"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                !expired.iter().any(|e| e == ep)
            });
            drop(list);
            state.persist_push_subs();
        }
        let mut resp = Json::obj();
        resp.set("ok", Json::Bool(configured));
        resp.set("configured", Json::Bool(configured));
        resp.set("sent", Json::int(sent as i64));
        resp.set("pruned", Json::int(expired.len() as i64));
        if !configured {
            resp.set(
                "message",
                Json::str("Configure VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY environment variables to enable Web Push delivery."),
            );
        }
        return Response::json_str(200, resp.to_json_string());
    }

    // ── SEO & VERIFICATION ROUTES ────────────────────────────────────────────
    if path == "/robots.txt" {
        let base = base_url(req);
        let body = format!(
            "# Paper Flow — Robots.txt\nUser-agent: *\nAllow: /\nDisallow: /api/\nSitemap: {}/sitemap.xml\n",
            base
        );
        return Response::text(200, body);
    }

    if matches!(path, "/sitemap.xml" | "/sitemap_index.xml" | "/sitemap") {
        let base = base_url(req);
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n  <url><loc>{}/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>\n</urlset>\n",
            base
        );
        return Response::new(200, xml.into_bytes(), "application/xml; charset=utf-8")
            .with_header("X-Robots-Tag", "all");
    }

    if let Some(rest) = path.strip_prefix("/google") {
        if let Some(code) = rest.strip_suffix(".html") {
            if !code.is_empty() && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                return Response::html(200, format!("google-site-verification: google{}.html", code));
            }
        }
    }

    if path == "/.well-known/assetlinks.json" {
        return serve_static_file(state, req, ".well-known/assetlinks.json", false);
    }
    if path == "/.well-known/security.txt" {
        return serve_static_file(state, req, ".well-known/security.txt", false);
    }

    // ── ZERO-HTML RUST SHELL & COMPILED ASSETS ───────────────────────────────
    if path == "/app.css" {
        return state.shell.serve_css(req);
    }
    if path == "/app.js" {
        return state.shell.serve_js(req);
    }
    if path == "/motion.js" {
        return state.shell.serve_motion(req);
    }
    if path == "/" || path == "/index.html" || path.starts_with("/flow/") {
        return state.shell.serve_document(req);
    }

    let trimmed = path.trim_start_matches('/');
    if is_safe_rel_path(trimmed) {
        let r = serve_static_file(state, req, trimmed, false);
        if r.status != 404 {
            return r;
        }
        let pub_rel = format!("public/{}", trimmed);
        let r2 = serve_static_file(state, req, &pub_rel, false);
        if r2.status != 404 {
            return r2;
        }
    }

    if path.starts_with("/api/") {
        return err_json(404, "API route not found.");
    }
    Response::text(404, "Not found")
}

fn serve_static_file(state: &Arc<AppState>, req: &Request, rel: &str, no_cache: bool) -> Response {
    let full = state.root_dir.join(rel);
    let Ok(meta) = fs::metadata(&full) else {
        return Response::text(404, "Not found");
    };
    if !meta.is_file() {
        return Response::text(404, "Not found");
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let key = rel.to_string();
    let cached_hit = {
        let cache = state.file_cache.read().unwrap();
        cache.get(&key).filter(|c| c.mtime == mtime).map(|c| {
            (c.mime, c.raw.clone(), c.gz.clone())
        })
    };

    let (mime, raw, gz) = match cached_hit {
        Some(hit) => hit,
        None => {
            let Ok(bytes) = fs::read(&full) else {
                return Response::text(404, "Not found");
            };
            let mime = mime_for_path(rel);
            let gz = if is_compressible_mime(mime) && bytes.len() >= 1024 && bytes.len() <= 4 * 1024 * 1024 {
                gzip_bytes(&bytes).filter(|g| g.len() < bytes.len())
            } else {
                None
            };
            if bytes.len() <= 4 * 1024 * 1024 {
                let mut cache = state.file_cache.write().unwrap();
                cache.insert(
                    key,
                    CachedFile {
                        mtime,
                        mime,
                        raw: bytes.clone(),
                        gz: gz.clone(),
                    },
                );
            }
            (mime, bytes, gz)
        }
    };

    let cache_ctrl = if no_cache || rel == "sw.js" {
        "no-store, no-cache, must-revalidate"
    } else if rel.ends_with(".wasm") {
        "public, max-age=300, must-revalidate"
    } else {
        "public, max-age=86400"
    };

    if req.accepts_gzip() {
        if let Some(gz_bytes) = gz {
            return Response::new(200, gz_bytes, mime)
                .with_header("Content-Encoding", "gzip")
                .with_header("Vary", "Accept-Encoding")
                .with_header("Cache-Control", cache_ctrl)
                .with_header("X-Powered-By", "PaperFlow-Rust");
        }
    }

    Response::new(200, raw, mime)
        .with_header("Cache-Control", cache_ctrl)
        .with_header("X-Powered-By", "PaperFlow-Rust")
}

fn serve_apk(state: &Arc<AppState>, req: &Request, candidates: &[&str], filename: &str) -> Response {
    let target = candidates
        .iter()
        .map(|c| state.root_dir.join(c))
        .find(|p| p.is_file());
    let Some(path) = target else {
        return Response::text(404, "APK not found");
    };
    let Ok(bytes) = fs::read(&path) else {
        return Response::text(404, "APK read error");
    };
    let total = bytes.len();
    let disp = format!("attachment; filename=\"{}\"", filename);

    if let Some(range_hdr) = req.header("range") {
        if let Some((start, end)) = parse_byte_range(range_hdr, total) {
            let slice = bytes[start..=end].to_vec();
            return Response::new(206, slice, "application/vnd.android.package-archive")
                .with_header("Content-Range", format!("bytes {}-{}/{}", start, end, total))
                .with_header("Accept-Ranges", "bytes")
                .with_header("Content-Disposition", disp)
                .with_header("Cache-Control", "no-store, no-cache, must-revalidate")
                .with_header("Access-Control-Allow-Origin", "*");
        }
        return Response::empty(416)
            .with_header("Content-Range", format!("bytes */{}", total));
    }

    Response::new(200, bytes, "application/vnd.android.package-archive")
        .with_header("Accept-Ranges", "bytes")
        .with_header("Content-Disposition", disp)
        .with_header("Cache-Control", "no-store, no-cache, must-revalidate")
        .with_header("X-Content-Type-Options", "nosniff")
        .with_header("Access-Control-Allow-Origin", "*")
}

fn get_or_refresh_news(state: &Arc<AppState>, force: bool) -> Vec<Json> {
    let now = now_ms();
    let should_refresh = {
        let ns = state.news_state.read().unwrap();
        force || ns.items.is_empty() || (now - ns.last_updated) > NEWS_REFRESH_INTERVAL_MS
    };
    if should_refresh {
        refresh_news_sync(state, force);
    }
    let ns = state.news_state.read().unwrap();
    ns.items
        .iter()
        .filter(|it| {
            let ts = it
                .get("publishedAt")
                .or_else(|| it.get("createdAt"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            ts >= now - NEWS_MAX_AGE_MS
        })
        .cloned()
        .collect()
}

fn refresh_news_sync(state: &Arc<AppState>, _force: bool) {
    {
        let mut ns = state.news_state.write().unwrap();
        if ns.refreshing {
            return;
        }
        ns.refreshing = true;
    }
    let custom = state.custom_sources.read().unwrap().clone();
    let (items, grounding) = fetch_all_news_items(&custom);
    let mut ns = state.news_state.write().unwrap();
    if !items.is_empty() {
        ns.items = items;
        ns.grounding = grounding;
        ns.last_updated = now_ms();
    }
    ns.refreshing = false;
}

fn build_channels_payload(state: &Arc<AppState>, actor_raw: &str) -> Json {
    let actor = normalize_actor(actor_raw);
    let db = state.channels_db.read().unwrap();

    let mut ch_out = Vec::new();
    if let Some(channels) = db.get("channels").and_then(|v| v.as_arr()) {
        for ch in channels {
            let mut copy = ch.clone();
            let followers = ch.get("followers").and_then(|v| v.as_arr()).map(|a| a.to_vec()).unwrap_or_default();
            let base = ch.get("seedFollowerBase").and_then(|v| v.as_i64()).unwrap_or(0);
            let is_f = !actor.is_empty() && followers.iter().any(|f| f.as_str() == Some(actor.as_str()));
            copy.set("memberCount", Json::int(base + followers.len() as i64));
            copy.set("isFollowing", Json::Bool(is_f));
            ch_out.push(copy);
        }
    }

    let mut followed_users = Json::arr();
    let mut creator_counts = Json::obj();
    if let Some(uf) = db.get("userFollows").and_then(|v| v.as_obj()) {
        if let Some(arr) = uf.get(&actor) {
            followed_users = arr.clone();
        }
        for arr_j in uf.values() {
            if let Some(arr) = arr_j.as_arr() {
                for target in arr {
                    if let Some(t) = target.as_str() {
                        let cur = creator_counts.get(t).and_then(|v| v.as_i64()).unwrap_or(0);
                        creator_counts.set(t, Json::int(cur + 1));
                    }
                }
            }
        }
    }

    let mut votes_summary = Json::obj();
    if let Some(pv) = db.get("postVotes").and_then(|v| v.as_obj()) {
        for (pid, rec) in pv {
            let up = rec.get("up").and_then(|v| v.as_arr()).map(|a| a.to_vec()).unwrap_or_default();
            let down = rec.get("down").and_then(|v| v.as_arr()).map(|a| a.to_vec()).unwrap_or_default();
            let uv = if !actor.is_empty() && up.iter().any(|k| k.as_str() == Some(actor.as_str())) {
                1
            } else if !actor.is_empty() && down.iter().any(|k| k.as_str() == Some(actor.as_str())) {
                -1
            } else {
                0
            };
            let mut s = Json::obj();
            s.set("score", Json::int(up.len() as i64 - down.len() as i64));
            s.set("upvotes", Json::int(up.len() as i64));
            s.set("downvotes", Json::int(down.len() as i64));
            s.set("userVote", Json::int(uv));
            votes_summary.set(pid, s);
        }
    }

    let mut polls_summary = Json::obj();
    if let Some(polls) = db.get("postPolls").and_then(|v| v.as_obj()) {
        for (pid, poll) in polls {
            polls_summary.set(pid, normalize_poll(poll, &actor));
        }
    }

    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("channels", Json::Arr(ch_out));
    resp.set("followedUsers", followed_users);
    resp.set("creatorFollowerCounts", creator_counts);
    resp.set("postVotes", votes_summary);
    resp.set("postChannels", db.get("postChannels").cloned().unwrap_or_else(Json::obj));
    resp.set("postPolls", polls_summary);
    resp.set("postGalleries", db.get("postGalleries").cloned().unwrap_or_else(Json::obj));
    resp.set("postLinkPreviews", db.get("postLinkPreviews").cloned().unwrap_or_else(Json::obj));
    let cposts = db
        .get("channelPosts")
        .and_then(|v| v.as_arr())
        .map(|a| a.iter().take(120).cloned().collect())
        .unwrap_or_default();
    resp.set("channelPosts", Json::Arr(cposts));
    resp
}

fn handle_create_channel(state: &Arc<AppState>, req: &Request) -> Response {
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let name = trim_chars(body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim(), 48);
    let creator = normalize_username(body.get("creatorUsername").and_then(|v| v.as_str()).unwrap_or(""));
    let slug = normalize_slug(
        body.get("slug")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&name),
    );
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(&creator));

    if creator.len() < 2 {
        return err_json(401, "Please sign in with your account to create a public channel.");
    }
    if name.len() < 2 || slug.len() < 2 {
        return err_json(400, "Channel name and handle must be at least 2 characters.");
    }
    if slug == "hotties" {
        return err_json(400, "That channel name is reserved.");
    }

    let accent_raw = body.get("accent").and_then(|v| v.as_str()).unwrap_or("#c84b2f");
    let accent = if accent_raw.len() == 7 && accent_raw.starts_with('#') {
        accent_raw
    } else {
        "#c84b2f"
    };

    let mut ch = Json::obj();
    ch.set("slug", Json::str(&slug));
    ch.set("name", Json::str(&name));
    ch.set("tagline", Json::str(trim_chars(body.get("tagline").and_then(|v| v.as_str()).unwrap_or(""), 110)));
    ch.set("description", Json::str(trim_chars(body.get("description").and_then(|v| v.as_str()).unwrap_or(&name), 360)));
    ch.set("icon", Json::str(trim_chars(body.get("icon").and_then(|v| v.as_str()).unwrap_or("✦"), 4)));
    ch.set("accent", Json::str(accent));
    ch.set("coverGradient", Json::str(format!("linear-gradient(135deg, #171310 0%, {} 100%)", accent)));
    ch.set("coverImage", Json::str(""));
    ch.set("category", Json::str(body.get("category").and_then(|v| v.as_str()).unwrap_or("other")));
    ch.set("linkedNewsSectors", Json::arr());
    ch.set("creatorUsername", Json::str(&creator));
    ch.set("verified", Json::Bool(creator == "marvelist"));
    ch.set("seedFollowerBase", Json::int(0));
    ch.set("followers", Json::Arr(if actor.is_empty() { vec![] } else { vec![Json::str(&actor)] }));
    ch.set("rules", Json::Arr(vec![Json::str("Be respectful and keep discussions constructive.")]));
    ch.set("createdAt", Json::int(now_ms()));

    {
        let mut db = state.channels_db.write().unwrap();
        let list = db.get_mut("channels").and_then(|v| v.as_arr_mut());
        if let Some(arr) = list {
            if arr.iter().any(|c| c.get("slug").and_then(|v| v.as_str()) == Some(slug.as_str())) {
                return err_json(409, &format!("c/{} already exists.", slug));
            }
            arr.insert(0, ch.clone());
        }
    }
    state.persist_channels();

    ch.set("memberCount", Json::int(1));
    ch.set("isFollowing", Json::Bool(true));
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("channel", ch);
    resp.set("state", build_channels_payload(state, &actor));
    Response::json_str(201, resp.to_json_string())
}

fn handle_channel_follow(state: &Arc<AppState>, slug_raw: &str, req: &Request) -> Response {
    let slug = normalize_slug(slug_raw);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(""));
    if actor.is_empty() {
        return err_json(400, "Missing user identifier.");
    }
    let mut is_following = false;
    let mut member_count = 0i64;
    let mut found = false;
    {
        let mut db = state.channels_db.write().unwrap();
        if let Some(arr) = db.get_mut("channels").and_then(|v| v.as_arr_mut()) {
            if let Some(ch) = arr.iter_mut().find(|c| c.get("slug").and_then(|v| v.as_str()) == Some(slug.as_str())) {
                found = true;
                let base = ch.get("seedFollowerBase").and_then(|v| v.as_i64()).unwrap_or(0);
                if ch.get("followers").and_then(|v| v.as_arr()).is_none() {
                    ch.set("followers", Json::arr());
                }
                if let Some(foll) = ch.get_mut("followers").and_then(|v| v.as_arr_mut()) {
                    if let Some(pos) = foll.iter().position(|x| x.as_str() == Some(actor.as_str())) {
                        foll.remove(pos);
                        is_following = false;
                    } else {
                        foll.push(Json::str(&actor));
                        is_following = true;
                    }
                    member_count = base + foll.len() as i64;
                }
            }
        }
    }
    if !found {
        return err_json(404, "Channel not found.");
    }
    state.persist_channels();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("slug", Json::str(slug));
    resp.set("isFollowing", Json::Bool(is_following));
    resp.set("memberCount", Json::int(member_count));
    Response::json_str(200, resp.to_json_string())
}

fn handle_user_follow(state: &Arc<AppState>, target_raw: &str, req: &Request) -> Response {
    let target = normalize_username(target_raw);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(""));
    if target.is_empty() || actor.is_empty() {
        return err_json(400, "Missing username or actor.");
    }
    let mut is_following = false;
    let mut list_out = Vec::new();
    let mut follower_count = 0i64;
    {
        let mut db = state.channels_db.write().unwrap();
        if db.get("userFollows").and_then(|v| v.as_obj()).is_none() {
            db.set("userFollows", Json::obj());
        }
        if let Some(uf) = db.get_mut("userFollows").and_then(|v| v.as_obj_mut()) {
            let entry = uf.entry(actor.clone()).or_insert_with(Json::arr);
            if let Some(arr) = entry.as_arr_mut() {
                if let Some(pos) = arr.iter().position(|x| x.as_str() == Some(target.as_str())) {
                    arr.remove(pos);
                    is_following = false;
                } else {
                    arr.push(Json::str(&target));
                    is_following = true;
                }
                list_out = arr.clone();
            }
            for arr_j in uf.values() {
                if let Some(arr) = arr_j.as_arr() {
                    if arr.iter().any(|x| x.as_str() == Some(target.as_str())) {
                        follower_count += 1;
                    }
                }
            }
        }
    }
    state.persist_channels();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("username", Json::str(target));
    resp.set("isFollowing", Json::Bool(is_following));
    resp.set("followerCount", Json::int(follower_count));
    resp.set("followedUsers", Json::Arr(list_out));
    Response::json_str(200, resp.to_json_string())
}

fn handle_post_vote(state: &Arc<AppState>, post_id_raw: &str, req: &Request) -> Response {
    let post_id = trim_chars(post_id_raw, 128);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(""));
    let dir = body.get("direction").and_then(|v| v.as_i64()).unwrap_or(0);
    if post_id.is_empty() || actor.is_empty() || !matches!(dir, -1 | 0 | 1) {
        return err_json(400, "Invalid vote payload.");
    }
    let (up_len, down_len);
    {
        let mut db = state.channels_db.write().unwrap();
        if db.get("postVotes").and_then(|v| v.as_obj()).is_none() {
            db.set("postVotes", Json::obj());
        }
        let pv = db.get_mut("postVotes").unwrap().as_obj_mut().unwrap();
        let rec = pv.entry(post_id.clone()).or_insert_with(|| {
            let mut o = Json::obj();
            o.set("up", Json::arr());
            o.set("down", Json::arr());
            o
        });
        let mut up: Vec<Json> = rec
            .get("up")
            .and_then(|v| v.as_arr())
            .map(|a| a.iter().filter(|x| x.as_str() != Some(actor.as_str())).cloned().collect())
            .unwrap_or_default();
        let mut down: Vec<Json> = rec
            .get("down")
            .and_then(|v| v.as_arr())
            .map(|a| a.iter().filter(|x| x.as_str() != Some(actor.as_str())).cloned().collect())
            .unwrap_or_default();
        if dir == 1 {
            up.push(Json::str(&actor));
        } else if dir == -1 {
            down.push(Json::str(&actor));
        }
        up_len = up.len() as i64;
        down_len = down.len() as i64;
        rec.set("up", Json::Arr(up));
        rec.set("down", Json::Arr(down));
    }
    state.persist_channels();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("postId", Json::str(post_id));
    resp.set("score", Json::int(up_len - down_len));
    resp.set("upvotes", Json::int(up_len));
    resp.set("downvotes", Json::int(down_len));
    resp.set("userVote", Json::int(dir));
    Response::json_str(200, resp.to_json_string())
}

fn handle_channel_post(state: &Arc<AppState>, slug_raw: &str, req: &Request) -> Response {
    let slug = normalize_slug(slug_raw);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let Some(mut post) = body.get("post").cloned() else {
        return err_json(400, "Invalid channel post payload.");
    };
    let pid = post.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let author = normalize_username(post.get("authorUsername").and_then(|v| v.as_str()).unwrap_or(""));
    if pid.is_empty() || author.len() < 2 {
        return err_json(401, "Sign in required to post in public channels.");
    }
    post.set("channelSlug", Json::str(&slug));
    {
        let mut db = state.channels_db.write().unwrap();
        if let Some(pc) = db.get_mut("postChannels").and_then(|v| v.as_obj_mut()) {
            pc.insert(pid.clone(), Json::str(&slug));
        }
        if let Some(arr) = db.get_mut("channelPosts").and_then(|v| v.as_arr_mut()) {
            arr.retain(|p| p.get("id").and_then(|v| v.as_str()) != Some(pid.as_str()));
            arr.insert(0, post.clone());
            arr.truncate(200);
        }
    }
    state.persist_channels();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("post", post);
    Response::json_str(200, resp.to_json_string())
}

fn handle_post_meta(state: &Arc<AppState>, post_id_raw: &str, req: &Request) -> Response {
    let post_id = trim_chars(post_id_raw, 128);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(""));
    let mut changed = false;
    {
        let mut db = state.channels_db.write().unwrap();
        if let Some(gal) = body.get("gallery").and_then(|v| v.as_arr()) {
            if !gal.is_empty() {
                if let Some(pg) = db.get_mut("postGalleries").and_then(|v| v.as_obj_mut()) {
                    pg.insert(post_id.clone(), Json::Arr(gal.iter().take(4).cloned().collect()));
                    changed = true;
                }
            }
        }
        if let Some(lp) = body.get("linkPreview") {
            if lp.get("url").and_then(|v| v.as_str()).is_some() {
                if let Some(plp) = db.get_mut("postLinkPreviews").and_then(|v| v.as_obj_mut()) {
                    plp.insert(post_id.clone(), lp.clone());
                    changed = true;
                }
            }
        }
        if let Some(poll) = body.get("poll") {
            if let Some(opts) = poll.get("options").and_then(|v| v.as_arr()) {
                if opts.len() >= 2 {
                    if let Some(pp) = db.get_mut("postPolls").and_then(|v| v.as_obj_mut()) {
                        if !pp.contains_key(&post_id) {
                            let mut p_obj = Json::obj();
                            p_obj.set("question", poll.get("question").cloned().unwrap_or_else(|| Json::str("")));
                            p_obj.set("expiresAt", poll.get("expiresAt").cloned().unwrap_or(Json::Null));
                            let norm_opts: Vec<Json> = opts
                                .iter()
                                .take(4)
                                .enumerate()
                                .map(|(i, o)| {
                                    let mut no = Json::obj();
                                    no.set("id", Json::str(o.get("id").and_then(|v| v.as_str()).unwrap_or(&format!("opt_{}", i))));
                                    no.set("text", Json::str(o.get("text").and_then(|v| v.as_str()).unwrap_or("")));
                                    no.set("votes", Json::arr());
                                    no
                                })
                                .collect();
                            p_obj.set("options", Json::Arr(norm_opts));
                            pp.insert(post_id.clone(), p_obj);
                            changed = true;
                        }
                    }
                }
            }
        }
    }
    if changed {
        state.persist_channels();
    }
    let db = state.channels_db.read().unwrap();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("postId", Json::str(&post_id));
    resp.set(
        "poll",
        db.get("postPolls")
            .and_then(|v| v.get(&post_id))
            .map(|p| normalize_poll(p, &actor))
            .unwrap_or(Json::Null),
    );
    resp.set(
        "gallery",
        db.get("postGalleries").and_then(|v| v.get(&post_id)).cloned().unwrap_or(Json::Null),
    );
    resp.set(
        "linkPreview",
        db.get("postLinkPreviews").and_then(|v| v.get(&post_id)).cloned().unwrap_or(Json::Null),
    );
    Response::json_str(200, resp.to_json_string())
}

fn handle_poll_vote(state: &Arc<AppState>, post_id_raw: &str, req: &Request) -> Response {
    let post_id = trim_chars(post_id_raw, 128);
    let body = Json::parse(req.body_str()).unwrap_or_else(|_| Json::obj());
    let opt_id = body.get("optionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let actor = normalize_actor(body.get("actorKey").and_then(|v| v.as_str()).unwrap_or(""));
    if post_id.is_empty() || opt_id.is_empty() || actor.is_empty() {
        return err_json(400, "Missing poll vote fields.");
    }
    let norm_out;
    {
        let mut db = state.channels_db.write().unwrap();
        let Some(poll) = db.get_mut("postPolls").and_then(|v| v.get_mut(&post_id)) else {
            return err_json(404, "Poll not found.");
        };
        let already = poll
            .get("options")
            .and_then(|v| v.as_arr())
            .and_then(|arr| arr.iter().find(|o| o.get("id").and_then(|v| v.as_str()) == Some(opt_id.as_str())))
            .and_then(|o| o.get("votes").and_then(|v| v.as_arr()))
            .map(|vs| vs.iter().any(|k| k.as_str() == Some(actor.as_str())))
            .unwrap_or(false);
        if let Some(arr) = poll.get_mut("options").and_then(|v| v.as_arr_mut()) {
            for o in arr.iter_mut() {
                let mut filtered: Vec<Json> = o
                    .get("votes")
                    .and_then(|v| v.as_arr())
                    .map(|vs| vs.iter().filter(|k| k.as_str() != Some(actor.as_str())).cloned().collect())
                    .unwrap_or_default();
                if !already && o.get("id").and_then(|v| v.as_str()) == Some(opt_id.as_str()) {
                    filtered.push(Json::str(&actor));
                }
                o.set("votes", Json::Arr(filtered));
            }
        }
        norm_out = normalize_poll(poll, &actor);
    }
    state.persist_channels();
    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("postId", Json::str(post_id));
    resp.set("poll", norm_out);
    Response::json_str(200, resp.to_json_string())
}

fn normalize_poll(poll: &Json, actor: &str) -> Json {
    let opts = poll.get("options").and_then(|v| v.as_arr()).unwrap_or(&[]);
    let total: usize = opts
        .iter()
        .map(|o| o.get("votes").and_then(|v| v.as_arr()).map(|a| a.len()).unwrap_or(0))
        .sum();
    let mut user_opt = Json::Null;
    let mut out_opts = Vec::new();
    for o in opts {
        let oid = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let votes = o.get("votes").and_then(|v| v.as_arr()).unwrap_or(&[]);
        if !actor.is_empty() && votes.iter().any(|k| k.as_str() == Some(actor)) {
            user_opt = Json::str(oid);
        }
        let count = votes.len();
        let pct = if total > 0 { ((count * 100) as f64 / total as f64).round() as i64 } else { 0 };
        let mut no = Json::obj();
        no.set("id", Json::str(oid));
        no.set("text", o.get("text").cloned().unwrap_or_else(|| Json::str("")));
        no.set("count", Json::int(count as i64));
        no.set("pct", Json::int(pct));
        out_opts.push(no);
    }
    let mut res = Json::obj();
    res.set("question", poll.get("question").cloned().unwrap_or_else(|| Json::str("")));
    res.set("expiresAt", poll.get("expiresAt").cloned().unwrap_or(Json::Null));
    res.set("totalVotes", Json::int(total as i64));
    res.set("userVoteOptionId", user_opt);
    res.set("options", Json::Arr(out_opts));
    res
}

#[allow(clippy::too_many_arguments)]
fn record_activity(
    state: &Arc<AppState>,
    kind: &str,
    target_raw: &str,
    actor: &str,
    actor_user: &str,
    channel_slug: &str,
    post_id: &str,
    text: &str,
) -> Option<Json> {
    let target = normalize_username(target_raw);
    if target.is_empty() || target == actor_user {
        return None;
    }
    let mut act = Json::obj();
    act.set("id", Json::str(format!("act_{}_{}", now_ms(), target.len())));
    act.set("type", Json::str(kind));
    act.set("targetUser", Json::str(target));
    act.set("actor", Json::str(actor));
    act.set("actorUsername", Json::str(actor_user));
    act.set("channelSlug", Json::str(channel_slug));
    act.set("postId", Json::str(post_id));
    act.set("text", Json::str(trim_chars(text, 200)));
    act.set("read", Json::Bool(false));
    act.set("createdAt", Json::int(now_ms()));
    {
        let mut db = state.channels_db.write().unwrap();
        if let Some(arr) = db.get_mut("activities").and_then(|v| v.as_arr_mut()) {
            arr.insert(0, act.clone());
            arr.truncate(500);
        }
    }
    state.persist_channels();
    Some(act)
}

fn handle_link_preview(state: &Arc<AppState>, req: &Request) -> Response {
    let raw = req.query_param("url").unwrap_or("").trim();
    if raw.is_empty() || raw.len() > 500 {
        return err_json(400, "Invalid URL.");
    }
    let normalized = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else {
        format!("https://{}", raw)
    };
    let Some(host) = extract_host(&normalized) else {
        return err_json(400, "Malformed URL.");
    };
    if is_blocked_host(&host) {
        return err_json(400, "URL host not allowed.");
    }
    let domain = host.trim_start_matches("www.").to_string();
    let now = now_ms();
    if let Some((ts, cached)) = state.link_cache.read().unwrap().get(&normalized) {
        if now - *ts < 3_600_000 {
            let mut resp = Json::obj();
            resp.set("ok", Json::Bool(true));
            resp.set("preview", cached.clone());
            return Response::json_str(200, resp.to_json_string());
        }
    }

    let mut preview = Json::obj();
    preview.set("url", Json::str(&normalized));
    preview.set("domain", Json::str(&domain));
    if let Some(html) = http_get_text(&normalized, 5, "text/html,application/xhtml+xml", 120_000) {
        let og_title = extract_meta_content(&html, &["og:title", "twitter:title"]);
        let title = if !og_title.is_empty() { og_title } else { extract_html_title(&html) };
        let desc = extract_meta_content(&html, &["og:description", "description"]);
        let img = extract_meta_content(&html, &["og:image", "twitter:image"]);
        let site = extract_meta_content(&html, &["og:site_name"]);
        preview.set("title", Json::str(trim_chars(if title.is_empty() { &domain } else { &title }, 140)));
        preview.set("description", Json::str(trim_chars(&desc, 220)));
        preview.set("image", Json::str(trim_chars(&img, 600)));
        preview.set("siteName", Json::str(trim_chars(if site.is_empty() { &domain } else { &site }, 60)));
    } else {
        preview.set("title", Json::str(&domain));
        preview.set("description", Json::str(""));
        preview.set("image", Json::str(""));
        preview.set("siteName", Json::str(&domain));
    }

    {
        let mut cache = state.link_cache.write().unwrap();
        if cache.len() >= MAX_CACHE_PREVIEW {
            if let Some(k) = cache.keys().next().cloned() {
                cache.remove(&k);
            }
        }
        cache.insert(normalized, (now, preview.clone()));
    }

    let mut resp = Json::obj();
    resp.set("ok", Json::Bool(true));
    resp.set("preview", preview);
    Response::json_str(200, resp.to_json_string())
}

fn handle_image_proxy(state: &Arc<AppState>, req: &Request) -> Response {
    let url = req.query_param("url").unwrap_or("").trim();
    if url.is_empty() || url.len() > 800 {
        return Response::text(400, "Invalid image URL");
    }
    let now = now_ms();
    if let Some((ts, ct, data)) = state.image_cache.read().unwrap().get(url) {
        if now - *ts < 3_600_000 {
            return Response::new(200, data.clone(), ct)
                .with_header("Cache-Control", "public, max-age=86400")
                .with_header("Access-Control-Allow-Origin", "*");
        }
    }
    let Some((ct, data)) = http_get_image_with_ct(url, 8) else {
        return Response::text(502, "Failed to proxy image");
    };
    {
        let mut cache = state.image_cache.write().unwrap();
        if cache.len() >= MAX_CACHE_IMAGES {
            if let Some(k) = cache.keys().next().cloned() {
                cache.remove(&k);
            }
        }
        cache.insert(url.to_string(), (now, ct.clone(), data.clone()));
    }
    Response::new(200, data, &ct)
        .with_header("Cache-Control", "public, max-age=86400")
        .with_header("Access-Control-Allow-Origin", "*")
}

fn is_safe_rel_path(rel: &str) -> bool {
    let p = Path::new(rel);
    !p.is_absolute()
        && p.components()
            .all(|c| matches!(c, Component::Normal(_)))
}

fn is_dev_request(req: &Request, body: &Json) -> bool {
    let u = body
        .get("usernameLower")
        .or_else(|| body.get("username"))
        .and_then(|v| v.as_str())
        .or_else(|| req.query_param("user"))
        .or_else(|| req.header("x-developer-user"))
        .unwrap_or("");
    normalize_username(u) == "marvelist"
}

fn normalize_username(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .trim_start_matches('@')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect()
}

fn normalize_actor(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == ':')
        .take(64)
        .collect()
}

fn normalize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 28 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

fn base_url(req: &Request) -> String {
    if let Ok(u) = env::var("APP_URL") {
        let t = u.trim_end_matches('/');
        if !t.is_empty() {
            return t.to_string();
        }
    }
    let proto = req.header("x-forwarded-proto").unwrap_or("https");
    let host = req
        .header("x-forwarded-host")
        .or_else(|| req.header("host"))
        .unwrap_or("paperflow.hs.vc");
    format!("{}://{}", proto, host)
}

fn ok_json() -> Response {
    Response::json_str(200, "{\"ok\":true}".to_string())
}

fn err_json(status: u16, msg: &str) -> Response {
    let mut j = Json::obj();
    j.set("ok", Json::Bool(false));
    j.set("error", Json::str(msg));
    Response::json_str(status, j.to_json_string())
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}
