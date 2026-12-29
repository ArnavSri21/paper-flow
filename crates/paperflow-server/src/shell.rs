use crate::http::{gzip_bytes, Request, Response};

pub const HEAD_META: &str = include_str!("shell_assets/head_meta.tpl");
pub const APP_CSS: &str = include_str!("shell_assets/app.css");
pub const BODY_TPL: &str = include_str!("shell_assets/body.tpl");
pub const APP_JS: &str = include_str!("shell_assets/app.js");
pub const MOTION_JS: &str = include_str!("shell_assets/motion.js");

pub struct CompiledAsset {
    mime: &'static str,
    raw: Vec<u8>,
    gz: Option<Vec<u8>>,
    cache_control: &'static str,
}

pub struct RustShell {
    doc: CompiledAsset,
    css: CompiledAsset,
    js: CompiledAsset,
    motion: CompiledAsset,
}

impl RustShell {
    pub fn build() -> Self {
        let doc_html = build_modular_document();
        Self {
            doc: compile_asset(
                doc_html.into_bytes(),
                "text/html; charset=utf-8",
                "no-store, no-cache, must-revalidate",
            ),
            css: compile_asset(
                APP_CSS.as_bytes().to_vec(),
                "text/css; charset=utf-8",
                "public, max-age=300, must-revalidate",
            ),
            js: compile_asset(
                APP_JS.as_bytes().to_vec(),
                "application/javascript; charset=utf-8",
                "public, max-age=300, must-revalidate",
            ),
            motion: compile_asset(
                MOTION_JS.as_bytes().to_vec(),
                "application/javascript; charset=utf-8",
                "public, max-age=300, must-revalidate",
            ),
        }
    }

    pub fn serve_document(&self, req: &Request) -> Response {
        serve_compiled(&self.doc, req)
    }

    pub fn serve_css(&self, req: &Request) -> Response {
        serve_compiled(&self.css, req)
    }

    pub fn serve_js(&self, req: &Request) -> Response {
        serve_compiled(&self.js, req)
    }

    pub fn serve_motion(&self, req: &Request) -> Response {
        serve_compiled(&self.motion, req)
    }
}

fn compile_asset(raw: Vec<u8>, mime: &'static str, cache_control: &'static str) -> CompiledAsset {
    let gz = if raw.len() >= 512 {
        gzip_bytes(&raw).filter(|g| g.len() < raw.len())
    } else {
        None
    };
    CompiledAsset {
        mime,
        raw,
        gz,
        cache_control,
    }
}

fn serve_compiled(asset: &CompiledAsset, req: &Request) -> Response {
    let accepts_gz = req
        .header("accept-encoding")
        .map(|v| v.to_ascii_lowercase().contains("gzip"))
        .unwrap_or(false);

    if accepts_gz {
        if let Some(gz) = &asset.gz {
            return Response::new(200, gz.clone(), asset.mime)
                .with_header("Content-Encoding", "gzip")
                .with_header("Vary", "Accept-Encoding")
                .with_header("Cache-Control", asset.cache_control)
                .with_header("X-Powered-By", "PaperFlow-Rust")
                .with_header("X-Rust-Shell", "zero-html");
        }
    }

    Response::new(200, asset.raw.clone(), asset.mime)
        .with_header("Vary", "Accept-Encoding")
        .with_header("Cache-Control", asset.cache_control)
        .with_header("X-Powered-By", "PaperFlow-Rust")
        .with_header("X-Rust-Shell", "zero-html")
}

/// Builds the modular web document dynamically in Rust (no `.html` files on disk).
/// Styles and JavaScript runtime are served separately from compiled Rust memory.
pub fn build_modular_document() -> String {
    let mut out = String::with_capacity(HEAD_META.len() + BODY_TPL.len() + 512);
    out.push_str("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n");
    out.push_str(HEAD_META);
    out.push_str("<link rel=\"stylesheet\" href=\"/app.css?v=1.0.9\" />\n");
    out.push_str("</head>\n<body>\n");
    out.push_str(BODY_TPL);
    out.push_str("<script type=\"module\" src=\"/app.js?v=1.0.9\"></script>\n");
    out.push_str("<script defer src=\"/motion.js?v=1.0.9\"></script>\n");
    out.push_str("</body>\n</html>\n");
    out
}

/// Builds a self-contained single-file document from compiled Rust memory
/// for offline Android WebView packaging via `--emit-shell`.
pub fn build_standalone_shell() -> String {
    let mut out = String::with_capacity(
        HEAD_META.len() + APP_CSS.len() + BODY_TPL.len() + APP_JS.len() + MOTION_JS.len() + 256,
    );
    out.push_str("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n");
    out.push_str(HEAD_META);
    out.push_str("<style>\n");
    out.push_str(APP_CSS);
    out.push_str("</style>\n</head>\n<body>\n");
    out.push_str(BODY_TPL);
    out.push_str("<script type=\"module\">\n");
    out.push_str(APP_JS);
    out.push_str("</script>\n<script>\n");
    out.push_str(MOTION_JS);
    out.push_str("</script>\n</body>\n</html>\n");
    out
}
