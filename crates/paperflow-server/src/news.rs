use crate::json::Json;
use std::collections::{BTreeMap, HashSet};
use std::process::Command;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

pub const NEWS_MAX_AGE_MS: i64 = 10 * 24 * 60 * 60 * 1000;
pub const NEWS_REFRESH_INTERVAL_MS: i64 = 3 * 60 * 1000;
pub const EQUAL_QUOTA_PER_CATEGORY: usize = 7;

pub const CORE_CATEGORIES: &[&str] = &[
    "hollywood",
    "bollywood",
    "marvel",
    "facts",
    "science",
    "games",
    "ai",
    "tech",
    "hotties",
];

#[derive(Clone)]
pub struct FeedDef {
    pub id: &'static str,
    pub name: &'static str,
    pub url: &'static str,
    pub default_topic: &'static str,
    pub category_key: &'static str,
}

pub const DEFAULT_RELIABLE_RSS_FEEDS: &[FeedDef] = &[
    FeedDef { id: "def_verge", name: "The Verge", url: "https://www.theverge.com/rss/index.xml", default_topic: "Tech & AI", category_key: "tech" },
    FeedDef { id: "def_arstechnica", name: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/technology-lab", default_topic: "Tech & AI", category_key: "tech" },
    FeedDef { id: "def_techcrunch", name: "TechCrunch Tech", url: "https://techcrunch.com/feed/", default_topic: "Tech & AI", category_key: "tech" },
    FeedDef { id: "def_techcrunch_ai", name: "TechCrunch AI", url: "https://techcrunch.com/category/artificial-intelligence/feed/", default_topic: "AI & Frontier Models", category_key: "ai" },
    FeedDef { id: "def_gnews_ai", name: "AI Breaking Desk", url: "https://news.google.com/rss/search?q=(OpenAI+OR+Anthropic+OR+Gemini+OR+Claude+OR+NVIDIA+AI)+when:7d&hl=en-US&gl=US&ceid=US:en", default_topic: "AI & Frontier Models", category_key: "ai" },
    FeedDef { id: "def_variety", name: "Variety Hollywood", url: "https://variety.com/feed/", default_topic: "Hollywood Cinema", category_key: "hollywood" },
    FeedDef { id: "def_thr", name: "The Hollywood Reporter", url: "https://www.hollywoodreporter.com/feed/", default_topic: "Hollywood Cinema", category_key: "hollywood" },
    FeedDef { id: "def_indianexpress_bollywood", name: "Indian Express Bollywood", url: "https://indianexpress.com/section/entertainment/bollywood/feed/", default_topic: "Bollywood Cinema", category_key: "bollywood" },
    FeedDef { id: "def_bollywoodhungama", name: "Bollywood Hungama", url: "https://www.bollywoodhungama.com/rss/news.xml", default_topic: "Bollywood Cinema", category_key: "bollywood" },
    FeedDef { id: "def_gnews_bollywood", name: "Bollywood Wire", url: "https://news.google.com/rss/search?q=(Bollywood+movie+OR+Shah+Rukh+Khan+OR+Ranbir+Kapoor+OR+Hindi+cinema)+when:7d&hl=en-IN&gl=IN&ceid=IN:en", default_topic: "Bollywood Cinema", category_key: "bollywood" },
    FeedDef { id: "def_gnews_marvel", name: "Marvel & MCU Wire", url: "https://news.google.com/rss/search?q=(Marvel+Studios+OR+MCU+OR+Avengers+OR+Spider-Man+OR+X-Men)+when:7d&hl=en-US&gl=US&ceid=US:en", default_topic: "Marvel & MCU", category_key: "marvel" },
    FeedDef { id: "def_smithsonian", name: "Smithsonian Smart News", url: "https://www.smithsonianmag.com/rss/smart-news/", default_topic: "Mind-Blowing Facts", category_key: "facts" },
    FeedDef { id: "def_mentalfloss", name: "Mental Floss Facts", url: "https://www.mentalfloss.com/rss.xml", default_topic: "Mind-Blowing Facts", category_key: "facts" },
    FeedDef { id: "def_gnews_facts", name: "Discovery & Oddities", url: "https://news.google.com/rss/search?q=(archaeology+discovery+OR+ancient+mystery+OR+weird+history+OR+fascinating+fact)+when:7d&hl=en-US&gl=US&ceid=US:en", default_topic: "Mind-Blowing Facts", category_key: "facts" },
    FeedDef { id: "def_livescience", name: "Live Science", url: "https://www.livescience.com/feeds/all", default_topic: "Science & Discovery", category_key: "science" },
    FeedDef { id: "def_sciencedaily", name: "ScienceDaily", url: "https://www.sciencedaily.com/rss/top/science.xml", default_topic: "Science & Discovery", category_key: "science" },
    FeedDef { id: "def_nasa", name: "NASA Breaking Science", url: "https://www.nasa.gov/news-release/feed/", default_topic: "Science & Discovery", category_key: "science" },
    FeedDef { id: "def_spacecom", name: "Space.com Science", url: "https://www.space.com/feeds/all", default_topic: "Science & Discovery", category_key: "science" },
    FeedDef { id: "def_ars_science", name: "Ars Technica Science", url: "https://feeds.arstechnica.com/arstechnica/science", default_topic: "Science & Discovery", category_key: "science" },
    FeedDef { id: "def_gamespot", name: "GameSpot News", url: "https://www.gamespot.com/feeds/news/", default_topic: "Gaming & Esports", category_key: "games" },
    FeedDef { id: "def_ign", name: "IGN Gaming", url: "https://feeds.feedburner.com/ign/all", default_topic: "Gaming & Esports", category_key: "games" },
    FeedDef { id: "def_polygon", name: "Polygon Gaming", url: "https://www.polygon.com/rss/index.xml", default_topic: "Gaming & Esports", category_key: "games" },
    FeedDef { id: "def_pagesix", name: "Page Six Celebrity & Glamour", url: "https://pagesix.com/feed/", default_topic: "Hotties & Glamour Icons", category_key: "hotties" },
    FeedDef { id: "def_gnews_hotties", name: "Glamour & Red Carpet Wire", url: "https://news.google.com/rss/search?q=(red+carpet+glamour+OR+supermodel+photoshoot+OR+Vogue+fashion+icon)+when:7d&hl=en-US&gl=US&ceid=US:en", default_topic: "Hotties & Glamour Icons", category_key: "hotties" },
];

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn default_sources_json() -> Json {
    let mut arr = Vec::with_capacity(DEFAULT_RELIABLE_RSS_FEEDS.len());
    for f in DEFAULT_RELIABLE_RSS_FEEDS {
        let mut obj = Json::obj();
        obj.set("id", Json::str(f.id));
        obj.set("name", Json::str(f.name));
        obj.set("url", Json::str(f.url));
        obj.set("defaultTopic", Json::str(f.default_topic));
        obj.set("categoryKey", Json::str(f.category_key));
        obj.set("isDefault", Json::Bool(true));
        arr.push(obj);
    }
    Json::Arr(arr)
}

pub fn is_blocked_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty()
        || h == "localhost"
        || h == "0.0.0.0"
        || h == "::1"
        || h.ends_with(".local")
        || h.ends_with(".internal")
        || h == "metadata.google.internal"
    {
        return true;
    }
    let parts: Vec<u8> = h.split('.').filter_map(|p| p.parse::<u8>().ok()).collect();
    if parts.len() == 4 {
        let (a, b) = (parts[0], parts[1]);
        if a == 10
            || a == 127
            || a == 0
            || (a == 169 && b == 254)
            || (a == 192 && b == 168)
            || (a == 172 && (16..=31).contains(&b))
        {
            return true;
        }
    }
    false
}

pub fn extract_host(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let host_port = rest.split(&['/', '?', '#'][..]).next()?;
    let host = host_port
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(host_port);
    let clean = host.split(':').next()?.trim().to_ascii_lowercase();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub fn http_get_text(url: &str, timeout_secs: u64, accept: &str, max_bytes: usize) -> Option<String> {
    let bytes = http_get_bytes(url, timeout_secs, accept, max_bytes)?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn http_get_bytes(url: &str, timeout_secs: u64, accept: &str, max_bytes: usize) -> Option<Vec<u8>> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return None;
    }
    let host = extract_host(url)?;
    if is_blocked_host(&host) {
        return None;
    }
    let mut cmd = Command::new("curl");
    cmd.arg("-sSL")
        .arg("--compressed")
        .arg("--max-redirs")
        .arg("5")
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("--connect-timeout")
        .arg(timeout_secs.min(5).to_string())
        .arg("-A")
        .arg("Mozilla/5.0 (compatible; PaperFlowRust/1.0.8; +https://paperflow.hs.vc)")
        .arg("-H")
        .arg(format!("Accept: {}", accept))
        .arg(url);
    let output = cmd.output().ok()?;
    if !output.status.success() || output.stdout.is_empty() {
        return None;
    }
    let mut data = output.stdout;
    if data.len() > max_bytes {
        data.truncate(max_bytes);
    }
    Some(data)
}

pub fn http_get_image_with_ct(url: &str, timeout_secs: u64) -> Option<(String, Vec<u8>)> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return None;
    }
    let host = extract_host(url)?;
    if is_blocked_host(&host) {
        return None;
    }
    let marker = b"\n__PF_CT__:";
    let output = Command::new("curl")
        .arg("-sSL")
        .arg("--max-redirs")
        .arg("5")
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("-A")
        .arg("Mozilla/5.0 (compatible; PaperFlowRust/1.0.8; +https://paperflow.hs.vc)")
        .arg("-w")
        .arg("\n__PF_CT__:%{content_type}")
        .arg(url)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let buf = output.stdout;
    if buf.len() > 6 * 1024 * 1024 {
        return None;
    }
    let pos = buf
        .windows(marker.len())
        .rposition(|w| w == marker)?;
    let body = buf[..pos].to_vec();
    let ct = String::from_utf8_lossy(&buf[pos + marker.len()..])
        .trim()
        .to_ascii_lowercase();
    if body.is_empty() || !ct.starts_with("image/") {
        return None;
    }
    Some((ct, body))
}

pub fn fetch_all_news_items(custom_sources: &[Json]) -> (Vec<Json>, Vec<Json>) {
    let mut tasks: Vec<(String, String, String, String, bool)> = Vec::new();
    for f in DEFAULT_RELIABLE_RSS_FEEDS {
        tasks.push((
            f.name.to_string(),
            f.url.to_string(),
            f.default_topic.to_string(),
            f.category_key.to_string(),
            false,
        ));
    }
    for cs in custom_sources {
        let url = cs.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
        let name = cs.get("name").and_then(|v| v.as_str()).unwrap_or("Custom Source").trim();
        let cat = cs.get("categoryKey").and_then(|v| v.as_str()).unwrap_or("tech").trim();
        let topic = cs.get("defaultTopic").and_then(|v| v.as_str()).unwrap_or(name).trim();
        if !url.is_empty() {
            tasks.push((name.to_string(), url.to_string(), topic.to_string(), cat.to_string(), true));
        }
    }

    // Fetch RSS/Atom feeds concurrently across OS threads in batches of 8
    let mut all_items: Vec<Json> = Vec::new();
    let mut grounding: Vec<Json> = Vec::new();
    let now = now_ms();

    for chunk in tasks.chunks(8) {
        let mut handles = Vec::new();
        for (name, url, topic, cat, is_custom) in chunk {
            let (name, url, topic, cat, is_custom) =
                (name.clone(), url.clone(), topic.clone(), cat.clone(), *is_custom);
            handles.push(thread::spawn(move || {
                let xml = http_get_text(
                    &url,
                    7,
                    "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
                    512 * 1024,
                )?;
                let parsed = parse_rss_or_atom(&xml, &name, &topic, &cat, is_custom, now);
                Some((name, url, parsed))
            }));
        }
        for h in handles {
            if let Ok(Some((name, url, items))) = h.join() {
                if !items.is_empty() {
                    let mut src = Json::obj();
                    src.set("title", Json::str(name));
                    src.set("url", Json::str(url));
                    grounding.push(src);
                    all_items.extend(items);
                }
            }
        }
    }

    let balanced = balance_news_items(all_items, EQUAL_QUOTA_PER_CATEGORY);
    (balanced, grounding)
}

fn balance_news_items(items: Vec<Json>, quota: usize) -> Vec<Json> {
    let mut custom_items: Vec<Json> = Vec::new();
    let mut buckets: BTreeMap<&str, Vec<Json>> = BTreeMap::new();
    for &c in CORE_CATEGORIES {
        buckets.insert(c, Vec::new());
    }

    let mut seen_ids = HashSet::new();
    let mut seen_titles = HashSet::new();

    for item in items {
        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let title_key: String = title
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(64)
            .collect();
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if (!id.is_empty() && seen_ids.contains(&id))
            || (!title_key.is_empty() && seen_titles.contains(&title_key))
        {
            continue;
        }
        if !id.is_empty() {
            seen_ids.insert(id);
        }
        if !title_key.is_empty() {
            seen_titles.insert(title_key);
        }
        if item.get("isCustomDeveloperSource").and_then(|v| v.as_bool()).unwrap_or(false) {
            custom_items.push(item);
            continue;
        }
        let raw_cat = item.get("categoryKey").and_then(|v| v.as_str()).unwrap_or("tech");
        let norm = match raw_cat {
            "cinema" => "hollywood",
            k if CORE_CATEGORIES.contains(&k) => k,
            _ => "tech",
        };
        if let Some(b) = buckets.get_mut(norm) {
            b.push(item);
        }
    }

    let mut out = Vec::new();
    custom_items.sort_by_key(|x| std::cmp::Reverse(item_ts(x)));
    out.extend(custom_items.into_iter().take(20));

    for &c in CORE_CATEGORIES {
        if let Some(mut list) = buckets.remove(c) {
            list.sort_by_key(|x| std::cmp::Reverse(item_ts(x)));
            out.extend(list.into_iter().take(quota));
        }
    }

    out.sort_by_key(|x| std::cmp::Reverse(item_ts(x)));
    out
}

fn item_ts(item: &Json) -> i64 {
    item.get("publishedAt")
        .or_else(|| item.get("createdAt"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
}

pub fn parse_rss_or_atom(
    xml: &str,
    source_name: &str,
    default_topic: &str,
    category_key: &str,
    is_custom: bool,
    now: i64,
) -> Vec<Json> {
    let mut results = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let is_atom = !lower.contains("<item") && lower.contains("<entry");
    let open_tag = if is_atom { "<entry" } else { "<item" };
    let close_tag = if is_atom { "</entry>" } else { "</item>" };

    let mut cursor = 0;
    while results.len() < 16 {
        let Some(rel_start) = lower[cursor..].find(open_tag) else {
            break;
        };
        let block_start = cursor + rel_start;
        // Make sure tag is <item> or <item ...> (not <itemprop>)
        let after = lower.as_bytes().get(block_start + open_tag.len()).copied();
        if !matches!(after, Some(b'>' | b' ' | b'\n' | b'\r' | b'\t')) {
            cursor = block_start + open_tag.len();
            continue;
        }
        let Some(rel_end) = lower[block_start..].find(close_tag) else {
            break;
        };
        let block = &xml[block_start..block_start + rel_end + close_tag.len()];
        cursor = block_start + rel_end + close_tag.len();

        let title = strip_html(&extract_xml_tag(block, "title").unwrap_or_default());
        if title.len() < 8 {
            continue;
        }

        let link = if is_atom {
            extract_atom_link(block).unwrap_or_default()
        } else {
            extract_xml_tag(block, "link")
                .map(|s| decode_entities(&strip_cdata(&s)).trim().to_string())
                .unwrap_or_default()
        };

        let raw_desc = extract_xml_tag(block, "content:encoded")
            .or_else(|| extract_xml_tag(block, "description"))
            .or_else(|| extract_xml_tag(block, "summary"))
            .or_else(|| extract_xml_tag(block, "content"))
            .unwrap_or_default();
        let clean_desc = strip_html(&raw_desc);

        let raw_date = extract_xml_tag(block, "pubDate")
            .or_else(|| extract_xml_tag(block, "published"))
            .or_else(|| extract_xml_tag(block, "updated"))
            .or_else(|| extract_xml_tag(block, "dc:date"))
            .unwrap_or_default();
        let mut pub_ms = parse_date_ms(&strip_cdata(&raw_date)).unwrap_or(now);
        // Clamp future-skewed pubDate labels (e.g. Bollywood Hungama IST +0200 quirk)
        if pub_ms > now {
            pub_ms = now - 60_000;
        }
        if pub_ms < now - NEWS_MAX_AGE_MS {
            continue;
        }

        let image_url = extract_rss_image(block, &raw_desc).unwrap_or_default();
        let id = deterministic_news_id(&title, &link);

        let summary = build_concise_summary(&title, &clean_desc, source_name, default_topic);

        let mut item = Json::obj();
        item.set("id", Json::str(id));
        item.set("title", Json::str(trim_chars(&title, 180)));
        item.set("body", Json::str(summary));
        item.set("linkUrl", Json::str(&link));
        item.set("linkTitle", Json::str(trim_chars(&title, 120)));
        item.set("sourceUrl", Json::str(&link));
        item.set("sourceName", Json::str(source_name));
        item.set("alias", Json::str(format!("{} · News Desk", source_name)));
        item.set("topic", Json::str(default_topic));
        item.set("categoryKey", Json::str(category_key));
        item.set("tag", Json::str("news"));
        item.set("isAiNews", Json::Bool(true));
        item.set("summarizedByAi", Json::Bool(true));
        item.set("docType", Json::str("ai_news"));
        item.set("isCustomDeveloperSource", Json::Bool(is_custom));
        item.set("isFallbackSeed", Json::Bool(false));
        if !image_url.is_empty() {
            item.set("bannerUrl", Json::str(&image_url));
            item.set("imageUrl", Json::str(&image_url));
        }
        item.set("publishedAt", Json::int(pub_ms));
        item.set("createdAt", Json::int(pub_ms));
        item.set("ts", Json::int(pub_ms));
        results.push(item);
    }
    results
}

fn build_concise_summary(title: &str, desc: &str, source_name: &str, topic: &str) -> String {
    let lead = desc.trim();
    if lead.len() >= 140 {
        let trimmed = trim_chars(lead, 1900);
        format!("{}\n\nSource briefing: {} · {}", trimmed, source_name, topic)
    } else if !lead.is_empty() {
        format!(
            "{}\n\nWhy it matters: {} is covering this {} update—tap the reference link below for the full source report and context.",
            lead, source_name, topic
        )
    } else {
        format!(
            "{}\n\nReported by {} in {}. Open the reference link below to read the complete story.",
            title, source_name, topic
        )
    }
}

pub fn deterministic_news_id(title: &str, url: &str) -> String {
    // Fast deterministic FNV-1a 64-bit hash (zero external crypto dep)
    let raw = format!("{}|{}", url.trim().to_ascii_lowercase(), title.trim().to_ascii_lowercase());
    let mut h: u64 = 0xcbf29ce484222325;
    for b in raw.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("__ainews__{:014x}", h & 0x00ff_ffff_ffff_ffff)
}

fn extract_xml_tag(block: &str, tag: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let tag_l = tag.to_ascii_lowercase();
    let open = format!("<{}", tag_l);
    let close = format!("</{}>", tag_l);
    let start_idx = lower.find(&open)?;
    let after_open = start_idx + open.len();
    let gt_rel = lower[after_open..].find('>')?;
    let content_start = after_open + gt_rel + 1;
    let end_rel = lower[content_start..].find(&close)?;
    Some(block[content_start..content_start + end_rel].trim().to_string())
}

fn extract_atom_link(block: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find("<link") {
        let start = pos + rel;
        let end_rel = lower[start..].find('>')?;
        let tag = &block[start..start + end_rel + 1];
        if let Some(href) = extract_attr(tag, "href") {
            let trimmed = decode_entities(&href);
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                return Some(trimmed);
            }
        }
        pos = start + end_rel + 1;
    }
    None
}

fn extract_rss_image(block: &str, raw_desc: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    for marker in ["<media:content", "<media:thumbnail", "<enclosure"] {
        if let Some(idx) = lower.find(marker) {
            if let Some(gt) = lower[idx..].find('>') {
                let tag = &block[idx..idx + gt + 1];
                if let Some(u) = extract_attr(tag, "url") {
                    if is_good_image_url(&u) {
                        return Some(decode_entities(&u));
                    }
                }
            }
        }
    }
    let desc_l = raw_desc.to_ascii_lowercase();
    if let Some(img_idx) = desc_l.find("<img") {
        if let Some(gt) = desc_l[img_idx..].find('>') {
            let tag = &raw_desc[img_idx..img_idx + gt + 1];
            if let Some(src) = extract_attr(tag, "src") {
                if is_good_image_url(&src) {
                    return Some(decode_entities(&src));
                }
            }
        }
    }
    None
}

pub fn extract_attr(tag: &str, attr: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{}=", attr.to_ascii_lowercase());
    let idx = lower.find(&needle)?;
    let rest = tag[idx + needle.len()..].trim_start();
    let first = rest.as_bytes().first().copied()?;
    if first == b'"' || first == b'\'' {
        let q = first as char;
        let end = rest[1..].find(q)?;
        Some(rest[1..1 + end].to_string())
    } else {
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '>' || c == '/')
            .unwrap_or(rest.len());
        Some(rest[..end].to_string())
    }
}

fn is_good_image_url(u: &str) -> bool {
    let clean = u.trim();
    if !clean.starts_with("https://") {
        return false;
    }
    let l = clean.to_ascii_lowercase();
    !["favicon", "logo", "avatar", "1x1", "pixel", "spacer", "badge", "gravatar", ".svg"]
        .iter()
        .any(|bad| l.contains(bad))
}

fn strip_cdata(s: &str) -> String {
    let t = s.trim();
    if let Some(inner) = t.strip_prefix("<![CDATA[") {
        if let Some(end) = inner.rfind("]]>") {
            return inner[..end].trim().to_string();
        }
    }
    t.to_string()
}

pub fn decode_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#8217;", "'")
        .replace("&#8216;", "'")
        .replace("&#8220;", "\"")
        .replace("&#8221;", "\"")
        .replace("&#8211;", "–")
        .replace("&#8212;", "—")
        .replace("&#038;", "&")
}

pub fn strip_html(raw: &str) -> String {
    let s = strip_cdata(raw);
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = decode_entities(&out);
    let mut collapsed = String::with_capacity(decoded.len());
    let mut prev_ws = false;
    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                collapsed.push(' ');
                prev_ws = true;
            }
        } else {
            collapsed.push(ch);
            prev_ws = false;
        }
    }
    collapsed.trim().to_string()
}

pub fn trim_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Parses RFC 2822 and ISO 8601 dates to Unix epoch ms without external deps.
pub fn parse_date_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // ISO 8601: 2026-12-29T10:20:30Z
    if s.len() >= 10 && s.as_bytes()[4] == b'-' && s.as_bytes()[7] == b'-' {
        let y: i64 = s[0..4].parse().ok()?;
        let m: u32 = s[5..7].parse().ok()?;
        let d: u32 = s[8..10].parse().ok()?;
        let (hh, mm, ss) = if s.len() >= 19 && (s.as_bytes()[10] == b'T' || s.as_bytes()[10] == b' ') {
            (
                s[11..13].parse::<i64>().unwrap_or(0),
                s[14..16].parse::<i64>().unwrap_or(0),
                s[17..19].parse::<i64>().unwrap_or(0),
            )
        } else {
            (0, 0, 0)
        };
        let days = days_from_civil(y, m, d);
        return Some((days * 86400 + hh * 3600 + mm * 60 + ss) * 1000);
    }
    // RFC 2822: Tue, 29 Dec 2026 10:20:30 GMT / +0000
    let cleaned = s.split_once(',').map(|(_, r)| r.trim()).unwrap_or(s);
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    if tokens.len() >= 4 {
        let d: u32 = tokens[0].parse().ok()?;
        let m = match tokens[1].to_ascii_lowercase().get(..3).unwrap_or("") {
            "jan" => 1,
            "feb" => 2,
            "mar" => 3,
            "apr" => 4,
            "may" => 5,
            "jun" => 6,
            "jul" => 7,
            "aug" => 8,
            "sep" => 9,
            "oct" => 10,
            "nov" => 11,
            "dec" => 12,
            _ => return None,
        };
        let mut y: i64 = tokens[2].parse().ok()?;
        if y < 100 {
            y += 2000;
        }
        let time_parts: Vec<&str> = tokens[3].split(':').collect();
        let hh: i64 = time_parts.first().and_then(|v| v.parse().ok()).unwrap_or(0);
        let mm: i64 = time_parts.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        let ss: i64 = time_parts.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
        let tz_offset_secs: i64 = tokens.get(4).and_then(|tz| parse_tz_offset(tz)).unwrap_or(0);
        let days = days_from_civil(y, m, d);
        let utc_secs = days * 86400 + hh * 3600 + mm * 60 + ss - tz_offset_secs;
        return Some(utc_secs * 1000);
    }
    None
}

fn parse_tz_offset(tz: &str) -> Option<i64> {
    if tz.eq_ignore_ascii_case("gmt") || tz.eq_ignore_ascii_case("utc") || tz == "Z" {
        return Some(0);
    }
    let sign: i64 = match tz.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let digits: String = tz[1..].chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() == 4 {
        let h: i64 = digits[0..2].parse().ok()?;
        let m: i64 = digits[2..4].parse().ok()?;
        return Some(sign * (h * 3600 + m * 60));
    }
    None
}

/// Howard Hinnant's civil-from-days inverse algorithm.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe as i64 - 719468
}

pub fn extract_meta_content(html: &str, keys: &[&str]) -> String {
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find("<meta") {
        let start = pos + rel;
        let Some(gt) = lower[start..].find('>') else {
            break;
        };
        let tag = &html[start..start + gt + 1];
        let prop = extract_attr(tag, "property").unwrap_or_default().to_ascii_lowercase();
        let name = extract_attr(tag, "name").unwrap_or_default().to_ascii_lowercase();
        for &k in keys {
            if prop == k || name == k {
                if let Some(c) = extract_attr(tag, "content") {
                    let dec = decode_entities(&c).trim().to_string();
                    if !dec.is_empty() {
                        return dec;
                    }
                }
            }
        }
        pos = start + gt + 1;
    }
    String::new()
}

pub fn extract_html_title(html: &str) -> String {
    extract_xml_tag(html, "title")
        .map(|s| decode_entities(&strip_html(&s)))
        .unwrap_or_default()
}
