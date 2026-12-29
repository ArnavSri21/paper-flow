use core::slice;
use core::str;
use std::cell::RefCell;

thread_local! {
    static RESULT_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(2048));
}

#[no_mangle]
pub extern "C" fn pf_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let mut buf = Vec::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn pf_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        let _ = Vec::from_raw_parts(ptr, 0, len);
    }
}

#[no_mangle]
pub extern "C" fn pf_result_len() -> usize {
    RESULT_BUF.with(|b| b.borrow().len())
}

#[no_mangle]
pub unsafe extern "C" fn pf_exec(
    op_ptr: *const u8,
    op_len: usize,
    arg_ptr: *const u8,
    arg_len: usize,
) -> *const u8 {
    let op = if op_ptr.is_null() || op_len == 0 {
        ""
    } else {
        str::from_utf8(slice::from_raw_parts(op_ptr, op_len)).unwrap_or("")
    };
    let arg = if arg_ptr.is_null() || arg_len == 0 {
        ""
    } else {
        str::from_utf8(slice::from_raw_parts(arg_ptr, arg_len)).unwrap_or("")
    };

    let out = dispatch(op, arg);
    RESULT_BUF.with(|b| {
        let mut v = b.borrow_mut();
        v.clear();
        v.extend_from_slice(out.as_bytes());
        v.as_ptr()
    })
}

fn dispatch(op: &str, arg: &str) -> String {
    match op {
        "esc" => escape_html(arg),
        "reading_time" => reading_time_label(arg),
        "hot_score" => hot_score(arg),
        "karma" => karma_score(arg),
        "badges" => badges_json(arg),
        "badges_html" => badges_html(arg),
        "normalize_url" => normalize_url(arg),
        "hostname" => format_hostname(arg),
        "rich_text" => format_rich_text_with_mentions(arg),
        "freshness" => freshness_json(arg),
        "clean_news" => clean_robotic_news_body(arg),
        "poll_html" => poll_card_inner_html(arg),
        "search_match" => search_match(arg),
        "version" => "paperflow-web-wasm/1.0.8".to_string(),
        _ => String::new(),
    }
}

// ── HTML Escaping ────────────────────────────────────────────────────────────
fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#039;"),
            _ => out.push(ch),
        }
    }
    out
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let b = c as u32;
                out.push_str(&format!("\\u{:04x}", b));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// ── Reading Time ─────────────────────────────────────────────────────────────
fn reading_time_label(text: &str) -> String {
    let words = text.split_whitespace().count();
    let mins = ((words as f64) / 210.0).round() as i64;
    let clamped = if mins < 1 { 1 } else { mins };
    format!("{} min read", clamped)
}

// ── Minimal RFC 8259 JSON Reader (zero dependencies) ─────────────────────────
#[derive(Clone, Debug)]
enum JVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(Vec<(String, JVal)>),
}

impl JVal {
    fn get(&self, key: &str) -> Option<&JVal> {
        match self {
            JVal::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn as_str(&self) -> &str {
        match self {
            JVal::Str(s) => s.as_str(),
            _ => "",
        }
    }
    fn as_f64(&self) -> f64 {
        match self {
            JVal::Num(n) => *n,
            JVal::Str(s) => s.trim().parse::<f64>().unwrap_or(0.0),
            JVal::Bool(b) => {
                if *b {
                    1.0
                } else {
                    0.0
                }
            }
            _ => 0.0,
        }
    }
    fn as_bool(&self) -> bool {
        match self {
            JVal::Bool(b) => *b,
            JVal::Num(n) => *n != 0.0,
            JVal::Str(s) => s == "true" || s == "1",
            _ => false,
        }
    }
    fn as_arr(&self) -> Option<&[JVal]> {
        match self {
            JVal::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
}

struct JParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            bytes: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse(&mut self) -> Option<JVal> {
        self.skip_ws();
        let b = *self.bytes.get(self.pos)?;
        match b {
            b'"' => self.parse_str().map(JVal::Str),
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b't' => self.expect(b"true").map(|_| JVal::Bool(true)),
            b'f' => self.expect(b"false").map(|_| JVal::Bool(false)),
            b'n' => self.expect(b"null").map(|_| JVal::Null),
            b'-' | b'0'..=b'9' => self.parse_num().map(JVal::Num),
            _ => None,
        }
    }

    fn expect(&mut self, lit: &[u8]) -> Option<()> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Some(())
        } else {
            None
        }
    }

    fn parse_str(&mut self) -> Option<String> {
        if *self.bytes.get(self.pos)? != b'"' {
            return None;
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Some(out);
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self.bytes.get(self.pos)?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000c}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code)
                            && self.bytes.get(self.pos) == Some(&b'\\')
                            && self.bytes.get(self.pos + 1) == Some(&b'u')
                        {
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if (0xDC00..=0xDFFF).contains(&low) {
                                let cp = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                if let Some(ch) = char::from_u32(cp) {
                                    out.push(ch);
                                }
                            }
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    other => out.push(other as char),
                }
            } else {
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && self.bytes[self.pos] != b'"'
                    && self.bytes[self.pos] != b'\\'
                {
                    self.pos += 1;
                }
                if let Ok(seg) = str::from_utf8(&self.bytes[start..self.pos]) {
                    out.push_str(seg);
                }
            }
        }
        None
    }

    fn parse_hex4(&mut self) -> Option<u16> {
        let s = str::from_utf8(self.bytes.get(self.pos..self.pos + 4)?).ok()?;
        self.pos += 4;
        u16::from_str_radix(s, 16).ok()
    }

    fn parse_num(&mut self) -> Option<f64> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-' => self.pos += 1,
                _ => break,
            }
        }
        let s = str::from_utf8(&self.bytes[start..self.pos]).ok()?;
        s.parse::<f64>().ok()
    }

    fn parse_arr(&mut self) -> Option<JVal> {
        self.pos += 1; // [
        let mut items = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Some(JVal::Arr(items));
        }
        loop {
            items.push(self.parse()?);
            self.skip_ws();
            match self.bytes.get(self.pos)? {
                b',' => self.pos += 1,
                b']' => {
                    self.pos += 1;
                    return Some(JVal::Arr(items));
                }
                _ => return None,
            }
        }
    }

    fn parse_obj(&mut self) -> Option<JVal> {
        self.pos += 1; // {
        let mut entries = Vec::new();
        self.skip_ws();
        if self.bytes.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Some(JVal::Obj(entries));
        }
        loop {
            self.skip_ws();
            let k = self.parse_str()?;
            self.skip_ws();
            if *self.bytes.get(self.pos)? != b':' {
                return None;
            }
            self.pos += 1;
            let v = self.parse()?;
            entries.push((k, v));
            self.skip_ws();
            match self.bytes.get(self.pos)? {
                b',' => self.pos += 1,
                b'}' => {
                    self.pos += 1;
                    return Some(JVal::Obj(entries));
                }
                _ => return None,
            }
        }
    }
}

fn parse_json(s: &str) -> Option<JVal> {
    JParser::new(s).parse()
}

// ── Reddit Hot Score ─────────────────────────────────────────────────────────
fn hot_score(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return "0".to_string();
    };
    let score = v.get("score").map(|x| x.as_f64()).unwrap_or(0.0);
    let comments = v.get("comments").map(|x| x.as_f64()).unwrap_or(0.0);
    let now = v.get("now").map(|x| x.as_f64()).unwrap_or(0.0);
    let ts = v.get("ts").map(|x| x.as_f64()).unwrap_or(now);
    let age_hours = ((now - ts) / 3_600_000.0).max(0.25);
    let hot = ((score + 1.0) + comments * 1.6) / (age_hours + 2.0).powf(1.32);
    format!("{:.8}", hot)
}

// ── Creator Karma ────────────────────────────────────────────────────────────
fn compute_karma(flows: f64, replies: f64, score_sum: f64, followers: f64) -> i64 {
    let k = (flows * 5.0) + (replies * 2.0) + (score_sum * 3.0) + (followers * 2.0);
    if k < 0.0 { 0 } else { k.round() as i64 }
}

fn karma_score(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return "0".to_string();
    };
    let flows = v.get("flows").map(|x| x.as_f64()).unwrap_or(0.0);
    let replies = v.get("replies").map(|x| x.as_f64()).unwrap_or(0.0);
    let score_sum = v.get("scoreSum").map(|x| x.as_f64()).unwrap_or(0.0);
    let followers = v.get("followers").map(|x| x.as_f64()).unwrap_or(0.0);
    compute_karma(flows, replies, score_sum, followers).to_string()
}

// ── Badges ───────────────────────────────────────────────────────────────────
struct Badge {
    label: &'static str,
    cls: &'static str,
    icon: &'static str,
}

fn collect_badges(v: &JVal) -> Vec<Badge> {
    let mut out = Vec::with_capacity(6);
    let is_dev = v.get("isDev").map(|x| x.as_bool()).unwrap_or(false);
    let is_verified = v.get("isVerified").map(|x| x.as_bool()).unwrap_or(false);
    let is_mod = v.get("isModAnywhere").map(|x| x.as_bool()).unwrap_or(false);
    let has_channel = v.get("hasChannel").map(|x| x.as_bool()).unwrap_or(false);
    let flows = v.get("flows").map(|x| x.as_f64()).unwrap_or(0.0);
    let karma = v.get("karma").map(|x| x.as_f64()).unwrap_or(0.0);

    if is_dev {
        out.push(Badge { label: "Dev", cls: "pf-badge-verified", icon: "⚡" });
    }
    if is_verified {
        out.push(Badge { label: "Verified", cls: "pf-badge-verified", icon: "✓" });
    }
    if is_mod {
        out.push(Badge { label: "Mod", cls: "pf-badge-mod", icon: "🛡" });
    }
    if has_channel {
        out.push(Badge { label: "Creator", cls: "pf-badge-creator", icon: "✦" });
    }
    if karma >= 120.0 {
        out.push(Badge { label: "Top Voice", cls: "pf-badge-top", icon: "▲" });
    } else if karma >= 35.0 || flows >= 3.0 {
        out.push(Badge { label: "OG", cls: "pf-badge-og", icon: "◆" });
    }
    out
}

fn badges_json(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return "[]".to_string();
    };
    let badges = collect_badges(&v);
    let mut out = String::from("[");
    for (i, b) in badges.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"label\":{},\"cls\":{},\"icon\":{}}}",
            json_escape(b.label),
            json_escape(b.cls),
            json_escape(b.icon)
        ));
    }
    out.push(']');
    out
}

fn badges_html(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return String::new();
    };
    let compact = v.get("compact").map(|x| x.as_bool()).unwrap_or(false);
    let badges = collect_badges(&v);
    let limit = if compact { 2 } else { badges.len() };
    let mut out = String::new();
    for b in badges.iter().take(limit) {
        out.push_str("<span class=\"pf-badge-chip ");
        out.push_str(b.cls);
        out.push_str("\">");
        out.push_str(b.icon);
        out.push(' ');
        out.push_str(&escape_html(b.label));
        out.push_str("</span>");
    }
    out
}

// ── URL Helpers ──────────────────────────────────────────────────────────────
fn normalize_url(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        t.to_string()
    } else {
        format!("https://{}", t)
    }
}

fn format_hostname(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    let rest = if let Some(i) = t.find("://") {
        &t[i + 3..]
    } else {
        return t.to_string();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if host_port.starts_with('[') {
        if let Some(end) = host_port.find(']') {
            &host_port[..=end]
        } else {
            host_port
        }
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    if host.is_empty() {
        return t.to_string();
    }
    let lower = host.to_ascii_lowercase();
    if let Some(stripped) = lower.strip_prefix("www.") {
        stripped.to_string()
    } else {
        lower
    }
}

// ── Rich Text @mentions ──────────────────────────────────────────────────────
fn is_mention_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn format_rich_text_with_mentions(raw: &str) -> String {
    let escaped = escape_html(raw);
    let bytes = escaped.as_bytes();
    let mut out = String::with_capacity(escaped.len() + 32);
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let valid_prefix = i == 0 || !is_mention_char(bytes[i - 1]);
            if valid_prefix {
                let mut j = i + 1;
                while j < bytes.len() && is_mention_char(bytes[j]) && (j - (i + 1)) < 24 {
                    j += 1;
                }
                let uname_len = j - (i + 1);
                if uname_len >= 2 {
                    let uname = &escaped[i + 1..j];
                    let lower = uname.to_ascii_lowercase();
                    out.push_str("<span class=\"pf-mention-link\" role=\"button\" tabindex=\"0\" onclick=\"event.stopPropagation(); openUserProfileModal('");
                    out.push_str(uname);
                    out.push_str("', '");
                    out.push_str(&lower);
                    out.push_str("', event)\">@");
                    out.push_str(uname);
                    out.push_str("</span>");
                    i = j;
                    continue;
                }
            }
        }
        let ch_start = i;
        i += 1;
        while i < bytes.len() && (bytes[i] & 0b1100_0000) == 0b1000_0000 {
            i += 1;
        }
        out.push_str(&escaped[ch_start..i]);
    }
    out
}

// ── News Freshness ───────────────────────────────────────────────────────────
fn freshness_json(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return "{\"isFresh\":false,\"label\":\"Cached · waiting for sync\"}".to_string();
    };
    let updated_at = v.get("updatedAt").map(|x| x.as_f64()).unwrap_or(0.0);
    if updated_at <= 0.0 {
        return "{\"isFresh\":false,\"label\":\"Cached · waiting for sync\"}".to_string();
    }
    let now = v.get("now").map(|x| x.as_f64()).unwrap_or(updated_at);
    let was_fresh = v.get("wasFresh").map(|x| x.as_bool()).unwrap_or(false);
    let age_ms = (now - updated_at).max(0.0);
    let age_mins = (age_ms / 60_000.0).floor() as i64;
    let age_text = if age_mins < 1 {
        "just now".to_string()
    } else if age_mins < 60 {
        format!("{}m ago", age_mins)
    } else {
        format!("{}h ago", age_mins / 60)
    };
    let is_fresh = was_fresh || age_ms < 900_000.0;
    let label = if is_fresh {
        format!("Fresh · {}", age_text)
    } else {
        format!("Cached · {}", age_text)
    };
    format!(
        "{{\"isFresh\":{},\"label\":{}}}",
        if is_fresh { "true" } else { "false" },
        json_escape(&label)
    )
}

// ── Clean Robotic News Copy ──────────────────────────────────────────────────
fn clean_robotic_news_body(raw: &str) -> String {
    const PREFIXES: &[&str] = &[
        "📌 Executive Briefing:",
        "📌 Key Overview:",
        "🔍 Technical & Industry Breakdown:",
        "🔍 Technical & Industry Details:",
        "💡 Why It Matters & Key Takeaways:",
        "💡 Why It Matters:",
        "⚡ The Unfiltered Verdict:",
        "⚡ Why It Matters Now:",
        "⚡ Why It Matters:",
        "🔥 ",
        "⚡ ",
        "📌 ",
        "🔍 ",
        "💡 ",
    ];

    let mut out = Vec::new();
    for para in raw.split("\n\n") {
        let mut p = para.trim();
        let mut changed = true;
        while changed {
            changed = false;
            for pref in PREFIXES {
                if let Some(rest) = p.strip_prefix(pref) {
                    p = rest.trim_start();
                    changed = true;
                }
            }
        }
        let cleaned = p
            .replace("📌 Executive Briefing:", "")
            .replace("📌 Key Overview:", "")
            .replace("🔍 Technical & Industry Breakdown:", "")
            .replace("🔍 Technical & Industry Details:", "")
            .replace("💡 Why It Matters & Key Takeaways:", "")
            .replace("💡 Why It Matters:", "")
            .replace("⚡ The Unfiltered Verdict:", "")
            .replace("⚡ Why It Matters Now:", "")
            .replace("⚡ Why It Matters:", "");
        let trimmed = cleaned.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
    }
    out.join("\n\n")
}

// ── Poll Card HTML ───────────────────────────────────────────────────────────
fn format_with_commas(n: i64) -> String {
    let neg = n < 0;
    let s = n.abs().to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3 + 1);
    if neg {
        out.push('-');
    }
    let len = s.len();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (len - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn poll_card_inner_html(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return String::new();
    };
    let post_id = v.get("postId").map(|x| x.as_str()).unwrap_or("");
    let expiry_label = v.get("expiryLabel").map(|x| x.as_str()).unwrap_or("Open poll");
    let expired = v.get("expired").map(|x| x.as_bool()).unwrap_or(false);
    let question = v.get("question").map(|x| x.as_str()).unwrap_or("");
    let user_voted = v
        .get("userVoteOptionId")
        .and_then(|x| match x {
            JVal::Str(s) if !s.is_empty() => Some(s.as_str()),
            _ => None,
        });
    let Some(options) = v.get("options").and_then(|x| x.as_arr()) else {
        return String::new();
    };
    if options.len() < 2 {
        return String::new();
    }

    let opt_sum: i64 = options
        .iter()
        .map(|o| o.get("count").map(|x| x.as_f64() as i64).unwrap_or(0))
        .sum();
    let raw_total = v.get("totalVotes").map(|x| x.as_f64() as i64).unwrap_or(0);
    let total_votes = if raw_total > 0 { raw_total } else { opt_sum };
    let show_bars = user_voted.is_some() || expired || total_votes > 0;
    let esc_post = escape_html(post_id);

    let mut out = String::with_capacity(512);
    if !question.is_empty() {
        out.push_str("<div class=\"pf-poll-question\">📊 ");
        out.push_str(&escape_html(question));
        out.push_str("</div>");
    }

    for opt in options {
        let opt_id = opt.get("id").map(|x| x.as_str()).unwrap_or("");
        let opt_text = opt.get("text").map(|x| x.as_str()).unwrap_or("");
        let count = opt.get("count").map(|x| x.as_f64()).unwrap_or(0.0);
        let pct = if total_votes > 0 {
            ((count / (total_votes as f64)) * 100.0).round() as i64
        } else {
            0
        };
        let is_voted = user_voted == Some(opt_id);

        out.push_str("<button type=\"button\" class=\"pf-poll-option ");
        if is_voted {
            out.push_str("voted");
        }
        out.push_str("\" onclick=\"voteOnPostPoll('");
        out.push_str(&esc_post);
        out.push_str("', '");
        out.push_str(&escape_html(opt_id));
        out.push_str("', event)\">");
        if show_bars {
            out.push_str(&format!(
                "<span class=\"pf-poll-bar\" style=\"width:{}%;\"></span>",
                pct
            ));
        }
        out.push_str("<span class=\"pf-poll-opt-label\">");
        if is_voted {
            out.push_str("✓ ");
        }
        out.push_str(&escape_html(opt_text));
        out.push_str("</span>");
        if show_bars {
            out.push_str(&format!("<span class=\"pf-poll-opt-pct\">{}%</span>", pct));
        }
        out.push_str("</button>");
    }

    let plural = if total_votes == 1 { "" } else { "s" };
    out.push_str(&format!(
        "<div class=\"pf-poll-meta\">{} vote{} · {}</div>",
        format_with_commas(total_votes),
        plural,
        escape_html(expiry_label)
    ));
    out
}

// ── Search Matcher ───────────────────────────────────────────────────────────
fn search_match(arg: &str) -> String {
    let Some(v) = parse_json(arg) else {
        return "0".to_string();
    };
    let q = v.get("q").map(|x| x.as_str()).unwrap_or("").to_lowercase();
    if q.is_empty() {
        return "1".to_string();
    }
    let clean_user_q = q.strip_prefix('@').unwrap_or(&q);
    let title = v.get("title").map(|x| x.as_str()).unwrap_or("").to_lowercase();
    let body = v.get("body").map(|x| x.as_str()).unwrap_or("").to_lowercase();
    let alias = v.get("alias").map(|x| x.as_str()).unwrap_or("").to_lowercase();
    let uname = v.get("uname").map(|x| x.as_str()).unwrap_or("").to_lowercase();
    let channel = v.get("channel").map(|x| x.as_str()).unwrap_or("").to_lowercase();

    let matched = title.contains(&q)
        || body.contains(&q)
        || alias.contains(clean_user_q)
        || uname.contains(clean_user_q)
        || (!channel.is_empty() && channel.contains(clean_user_q));
    if matched { "1" } else { "0" }.to_string()
}
