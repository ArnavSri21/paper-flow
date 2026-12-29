<script>
  // Restore dark mode immediately to avoid flash
  try {
    if (localStorage.getItem('paperflow_dark_mode_v1') === 'true') {
      document.body.classList.add('dark-mode');
    }
  } catch (e) {}
</script>

<div class="top-chrome" id="topChrome">
  <header>
    <div class="header-left">
      <button class="btn-hamburger" onclick="toggleSidePanel(true)" aria-label="Open menu" title="Menu">
        <span></span>
        <span></span>
        <span></span>
      </button>
      <div class="masthead" onclick="switchViewMode('board')" title="Back to All Flows">
        <h1 class="masthead-title">Paper Flow By Arnav Srivastava</h1>
        <div class="masthead-sub">Anonymous · Open · Live</div>
      </div>
    </div>
    <div class="header-right">
      <div class="header-meta" id="headerDate"></div>
      <div class="header-user-bar" id="headerUserBar">
        <button class="btn-login-trigger" onclick="openAuthModal('login')">Sign In / Register</button>
      </div>
    </div>
  </header>

  <div class="banner" id="topBanner">
    <div class="banner-left">
      <span class="banner-label">LIVE</span>
      <span class="banner-ticker">
        <span class="status-dot" id="statusDot"></span>
        <span id="statusText">Connecting to Firebase…</span>
      </span>
    </div>
    <div id="bannerUserStatus" style="opacity: 0.85;"></div>
  </div>

  <div class="offline-connectivity-banner" id="offlineConnectivityBanner" role="status" aria-live="polite">
    <span>⚡ Offline Mode — Cached flows, accounts &amp; encrypted messages are active. Changes sync automatically when reconnected.</span>
  </div>
  <div class="notif-permission-banner" id="notifPermissionPromptBanner" role="region" aria-label="Notification Permission">
    <span>🔔 <strong>Enable Notifications</strong> — Get alerts for replies, messages &amp; developer updates even in the background.</span>
    <div class="notif-perm-actions">
      <button type="button" class="btn-notif-allow" onclick="promptAndEnableNotificationsNow()">Allow Notifications</button>
      <button type="button" class="btn-notif-dismiss" onclick="dismissNotifPermissionBanner()" aria-label="Dismiss">✕</button>
    </div>
  </div>
</div>

<!-- HIDDEN SIDE PANEL DRAWER (OPENED VIA THREE DASHES) -->
<div class="side-panel-backdrop" id="sidePanelBackdrop" onclick="toggleSidePanel(false)"></div>
<aside class="side-panel" id="sidePanel" aria-label="Side Menu">
  <div class="side-panel-header">
    <span>Paper Flow Menu</span>
    <button class="modal-close" onclick="toggleSidePanel(false)" aria-label="Close side panel">✕</button>
  </div>
  <div class="side-panel-body">
    <div class="side-nav-group">
      <!-- ALL FLOWS BOARD -->
      <button type="button" class="btn-side-option active" id="sideBtnBoard" onclick="switchViewMode('board', 'all')">
        <span>📋 All Flows</span>
        <span class="side-option-badge" id="sideCountAll">0</span>
      </button>

      <!-- TECH & AI NEWS COLUMN (AI-SUMMARIZED, EXCLUSIVE TO NEWS COLUMN) -->
      <button type="button" class="btn-side-option" id="sideBtnNews" onclick="openNewsColumn()">
        <span>📰 Tech &amp; AI News</span>
        <span class="side-option-badge" id="sideCountNews">0</span>
      </button>

      <!-- PUBLIC CHANNELS DIRECTORY (INSTAGRAM × REDDIT COMMUNITIES) -->
      <button type="button" class="btn-side-option" id="sideBtnChannels" onclick="openChannelsDirectory()">
        <span># Public Channels</span>
        <span class="side-option-badge" id="sideCountChannels">0</span>
      </button>

      <!-- FOLLOWING FEED (FOLLOWED CHANNELS & CREATORS) -->
      <button type="button" class="btn-side-option" id="sideBtnFollowing" onclick="openFollowingFeed()">
        <span>✦ Following</span>
        <span class="side-option-badge" id="sideCountFollowing">0</span>
      </button>

      <!-- MY FLOWS OPTION -->
      <button type="button" class="btn-side-option" id="sideBtnMyFlows" onclick="switchViewMode('my-flows')">
        <span>✍ My Flows</span>
        <span class="side-option-badge" id="sideCountMyFlows">0</span>
      </button>

      <!-- STARRED FLOWS OPTION -->
      <button type="button" class="btn-side-option" id="sideBtnStarred" onclick="switchViewMode('starred')">
        <span>★ Starred Flows</span>
        <span class="side-option-badge" id="sideCountStarred">0</span>
      </button>

      <!-- ACTIVITY INBOX (REPLIES, @MENTIONS, FOLLOWS & UPVOTES) -->
      <button type="button" class="btn-side-option" id="sideBtnReplies" onclick="switchViewMode('replies')">
        <span>🔔 Activity</span>
        <span class="side-option-badge" id="sideCountReplies">0</span>
      </button>

      <!-- PAPER MESSAGES OPTION (ENCRYPTED WHATSAPP-STYLE MESSAGING) -->
      <button type="button" class="btn-side-option" id="sideBtnMessages" onclick="switchViewMode('messages')">
        <span>🔒 Paper Messages</span>
        <span class="side-option-badge" id="sideCountMessages">0</span>
      </button>

      <!-- DEVELOPER REPORTS SECTION (VISIBLE ONLY TO MARVELIST) -->
      <button type="button" class="btn-side-option" id="sideBtnReports" onclick="switchViewMode('reports')" style="display: none;">
        <span>🚩 Reports</span>
        <span class="side-option-badge" id="sideCountReports">0</span>
      </button>

      <!-- DEVELOPER NEWS SOURCES SECTION (VISIBLE ONLY TO MARVELIST) -->
      <button type="button" class="btn-side-option" id="sideBtnDevSources" onclick="openDeveloperSourcesModal()" style="display: none;">
        <span>📡 Manage News Sources</span>
        <span class="side-option-badge" id="sideCountDevSources">0</span>
      </button>

      <!-- ABOUT OPTION -->
      <button type="button" class="btn-side-option" onclick="openAboutModal()">
        <span>📖 About</span>
        <span>→</span>
      </button>

      <!-- DARK MODE TOGGLE -->
      <button type="button" class="btn-side-option" id="sideBtnDarkMode" onclick="toggleDarkMode()">
        <span id="darkModeLabel">🌙 Dark Mode</span>
        <span class="theme-switch-pill" id="darkModeStatusPill">OFF</span>
      </button>

      <!-- REPLY NOTIFICATIONS TOGGLE (MOBILE & LAPTOP) -->
      <button type="button" class="btn-side-option" id="sideBtnNotifications" onclick="toggleReplyNotifications()">
        <span id="notifMenuLabel">🔔 Reply Alerts</span>
        <span class="theme-switch-pill" id="notifStatusPill">ENABLE</span>
      </button>

      <!-- FEED DENSITY TOGGLE (COMPACT VS COMFORTABLE) -->
      <button type="button" class="btn-side-option" id="sideBtnDensity" onclick="toggleFeedDensity()">
        <span id="densityMenuLabel">▤ Compact Feed</span>
        <span class="theme-switch-pill" id="densityStatusPill">OFF</span>
      </button>

      <!-- EXPORT PERSONAL BACKUP -->
      <button type="button" class="btn-side-option" id="sideBtnExportBackup" onclick="exportMyPaperFlowBackup()">
        <span>💾 Export My Backup</span>
        <span>↓</span>
      </button>

      <!-- APP DOWNLOADS DROPDOWN MENU (IN SIDE PANEL) -->
      <div class="side-app-dropdown-wrap" id="sideAppDropdownWrap">
        <button type="button" class="btn-side-option side-app-dropdown-trigger" id="sideBtnAppDropdown" onclick="toggleSideAppDropdown(event)" aria-expanded="false">
          <span>📱 App</span>
          <span class="side-app-chevron" id="sideAppDropdownChevron">▾</span>
        </button>

        <div class="side-app-dropdown-menu" id="sideAppDropdownMenu">
          <!-- PAPER FLOW ANDROID APK DOWNLOAD -->
          <section class="paperflow-apk-section" id="paperflowApkSection" style="margin: 0;">
            <div class="paperflow-apk-header">
              <span>📱 Paper Flow Android</span>
              <span style="opacity: 0.85; font-size: 0.6rem;">v1.1.0 · LIVE SYNC</span>
            </div>
            <div class="paperflow-apk-body">
              <div class="paperflow-apk-top">
                <img src="/pwa-192x192.png" alt="Paper Flow App" class="paperflow-apk-icon" />
                <div>
                  <div class="paperflow-apk-title">
                    <span>Paper Flow APK</span>
                    <span class="apk-updated-tag">Updated</span>
                  </div>
                  <div class="paperflow-apk-sub">Matches the website 1:1 with Paper Messages reactions, reply quotes, edit/unsend, encrypted photos, pinned chats &amp; search, saved drafts, markdown &amp; hashtags, compact mode, backup export, and smart news fallback.</div>
                </div>
              </div>
              <a href="/Paper-Flow.apk?v=1.1.0" class="btn-paperflow-apk" id="sideApkDownloadBtn" download="Paper-Flow.apk" onclick="return downloadPaperFlowApk(event, this)">Download APK (v1.1.0) ↓</a>
            </div>
          </section>

          <!-- GAMES BANNER (INSIDE APP DROPDOWN) -->
          <section class="games-section" id="games" style="margin: 0;">
            <div class="games-header">
              <span>Games</span>
              <span class="obsidian-updated-badge" id="obsidianUpdatedBadge" style="margin-left: auto; font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.08em; background: rgba(167, 139, 250, 0.22); color: #c4b5fd; border: 1px solid rgba(167, 139, 250, 0.45); padding: 0.15rem 0.45rem; border-radius: 2px;">Updated · v1.0.0</span>
            </div>
            <div class="games-body">
              <div class="game-title">Obsidian Sudoku</div>
              <div class="game-sub" style="font-family: var(--sans); font-size: 0.74rem; color: #d8b4fe; line-height: 1.4; opacity: 0.9;">Minimalist dark-mode Sudoku with sleek animations, instant notes, and high-contrast logic grids.</div>
              <a href="/Obsidian-Sudoku.apk?v=1.0.0-b8" id="obsidianSudokuDownloadBtn" class="btn-obsidian-download" download="Obsidian-Sudoku.apk" onclick="return downloadObsidianSudokuApk(event, this)">Download APK ↓</a>
            </div>
          </section>
        </div>
      </div>
    </div>

    <!-- IN-APP UPDATE BOX (ONLY SHOWN ONCE UPDATES ARE AVAILABLE, NOT ALWAYS) -->
    <section class="paperflow-update-section" id="paperflowUpdateSection" style="display: none;">
      <div class="paperflow-update-header">
        <span>⚡ App Update Available</span>
        <span class="paperflow-update-badge" id="updateVersionBadge">Updated · v1.1.0</span>
      </div>
      <div class="paperflow-update-body">
        <div class="paperflow-update-title" id="updateTitle">A new version of Paper Flow is ready!</div>
        <div class="paperflow-update-notes" id="updateNotes">Paper Messages reactions, reply quotes, edit/unsend, encrypted photos, message search &amp; pinned chats, saved post drafts, markdown &amp; hashtag filtering, compact feed density toggle, backup export, and smart client news fallback.</div>
        <a href="/Paper-Flow.apk?v=1.1.0" class="btn-paperflow-update" id="btnInstallUpdate" download="Paper-Flow.apk" onclick="return downloadPaperFlowApk(event, this)">Update Paper Flow (v1.1.0) ↓</a>
      </div>
    </section>

    <!-- LIVE STATS (IN SIDE PANEL) -->
    <div class="sidebar-box">
      <div class="sidebar-box-header">Live Stats</div>
      <div class="sidebar-box-body">
        <div id="statsBox" style="font-family: var(--mono); font-size: 0.72rem; line-height: 2;"></div>
      </div>
    </div>
  </div>
</aside>

<!-- ABOUT BOX MODAL (OPENS WHEN USER CLICKS 'ABOUT' IN SIDE PANEL, RETRACTS ON OUTSIDE CLICK OR CROSS) -->
<div class="about-backdrop" id="aboutModalBackdrop" onclick="handleAboutBackdropClick(event)">
  <div class="about-window" onclick="event.stopPropagation()">
    <div class="about-window-header">
      <span>About Paperflow</span>
      <button class="modal-close" onclick="closeAboutModal()" aria-label="Close About">✕</button>
    </div>
    <div class="about-window-body">
      <div>
        <h2>About Paperflow</h2>
        <p class="about-lead" style="margin-top: 0.35rem;">Say what’s on your mind. No verification. No identity attached.</p>
      </div>

      <p>
        In a digital world dominated by verified badges, social pressure, and permanent records, <strong>Paperflow</strong> is a blank, open space built for honest human expression. It is a judgment-free community where you can share raw confessions, vent late-night thoughts, seek genuine guidance, or support others through life’s unspoken struggles.
      </p>

      <div>
        <h3>How Identity Works on Paperflow</h3>
        <p style="margin-top: 0.3rem;">We believe honest expression shouldn’t require surrendering your personal data.</p>
      </div>
      <ul>
        <li><strong>Pick Any Name:</strong> Choose a random handle, an alias, or an alter-ego for each session.</li>
        <li><strong>Zero Verification:</strong> No email address, no phone numbers, no passwords, and no social media linking required.</li>
        <li><strong>Zero Digital Baggage:</strong> Your alias exists only to let people converse with you in the threads. Nothing ties back to who you are in real life.</li>
      </ul>

      <div>
        <h3>What You Can Do</h3>
      </div>
      <ul>
        <li><strong>Confess &amp; Vent:</strong> Release thoughts, secrets, or reflections you’ve kept to yourself without worrying about being judged by people you know.</li>
        <li><strong>Ask for Guidance:</strong> Ask candid questions about relationships, dilemmas, or personal struggles, and get honest, grounded feedback from people who have been there.</li>
        <li><strong>Interact Freely:</strong> Read the feed, like confessions that resonate, and join the conversation in the comments to offer advice or solidarity.</li>
      </ul>

      <div>
        <h3>The Community Pact</h3>
        <p style="margin-top: 0.3rem;">Anonymity grants freedom, but a supportive space relies on respect. Paperflow is designed to be an outlet and a support net:</p>
      </div>
      <ol>
        <li><strong>Keep it Empathetic:</strong> Speak with care—behind every unverified name is a real person looking for perspective.</li>
        <li><strong>Protect Real Privacy:</strong> Never post personal contact details, real names, or identifying information about yourself or anyone else.</li>
        <li><strong>Zero Malice:</strong> Hate speech, targeted harassment, and threats will not be tolerated.</li>
      </ol>

      <div class="about-cta-links">
        <button type="button" class="about-cta-btn" onclick="closeAboutModal()">[Explore the Feed]</button>
        <span>·</span>
        <button type="button" class="about-cta-btn" onclick="closeAboutModal(); openComposeModal();">[Share a Thought]</button>
      </div>
    </div>
  </div>
</div>

<!-- MAIN FEED CONTAINER -->
<main class="container" role="main">
  <!-- ACTIVE VIEW BANNER FOR MY FLOWS / REPLIES PAGE -->
  <div class="view-mode-banner" id="viewModeBanner">
    <span id="viewModeBannerText">Viewing My Flows</span>
    <button type="button" class="btn-back-board" onclick="switchViewMode('board', 'all')">← Back to All Flows</button>
  </div>

  <!-- 1-CLICK QUICK COLUMN SWITCHER: ALL FLOWS vs TECH & AI NEWS -->
  <div class="quick-column-switcher" id="quickColumnSwitcher" role="tablist" aria-label="Switch between All Flows and Tech & AI News">
    <div class="quick-switch-slider-pill" id="quickSwitchPill" aria-hidden="true"></div>
    <button
      type="button"
      class="quick-switch-btn active"
      id="quickSwitchAll"
      onclick="switchViewMode('board', 'all')"
    >
      <span>📋 All Flows</span>
      <span class="quick-switch-count" id="quickSwitchCountAll">0</span>
    </button>
    <button
      type="button"
      class="quick-switch-btn news-switch"
      id="quickSwitchNews"
      onclick="openNewsColumn()"
    >
      <span>📰 Tech &amp; AI News</span>
      <span class="quick-switch-count" id="quickSwitchCountNews">0</span>
    </button>
  </div>

  <div class="feed-header">
    <div class="feed-header-left">
      <h2 class="feed-title" id="feedSectionTitle">The Board</h2>
      <div class="feed-count" id="feedCount">loading…</div>
    </div>

    <!-- TOP VIEW CONTROLS: SEARCH ICON BESIDE REDUCED-SIZE FILTER BUTTON -->
    <div class="feed-header-controls">
      <div class="floating-search-bubble" id="floatingSearchBubble">
        <button
          type="button"
          class="floating-search-trigger"
          id="floatingSearchTrigger"
          onclick="toggleFloatingSearch(event)"
          title="Search flows"
          aria-label="Search flows"
        >🔍</button>
        <input
          type="text"
          class="search-input"
          id="searchInput"
          placeholder="Search title, body, @user…"
          oninput="handleSearchInput()"
        />
        <button type="button" class="btn-search-clear" id="btnSearchClear" onclick="closeOrClearFloatingSearch(event)">✕</button>
      </div>

      <div class="filter-dropdown-wrap" id="filterDropdownWrap">
        <button type="button" class="btn-filter-dropdown" id="filterDropdownBtn" onclick="toggleFilterDropdown(event)">
          <span id="filterDropdownLabel" style="display:inline-flex;align-items:center;gap:0.35rem;">
            <span class="filter-color-dot dot-all"></span>
            <span>All Flows</span>
          </span>
          <span>▾</span>
        </button>
        <div class="filter-dropdown-menu" id="filterGroup"></div>
      </div>

      <button
        type="button"
        class="btn-density-toggle"
        id="feedDensityBtn"
        onclick="toggleFeedDensity()"
        title="Toggle compact or comfortable feed density"
        aria-label="Toggle feed density"
      >▤</button>
    </div>
  </div>

  <div id="feed">
    <div class="skeleton skel-card"></div>
    <div class="skeleton skel-card"></div>
    <div class="skeleton skel-card"></div>
  </div>

  <!-- PAPER MESSAGES: WHATSAPP-STYLE ENCRYPTED MESSAGING WORKSPACE -->
  <div class="paper-messages-shell" id="paperMessagesShell">
    <!-- Left Sidebar: Identity, Search, Tabs, Conversations / All Users -->
    <div class="pm-sidebar">
      <div class="pm-sidebar-header" id="pmSidebarHeader">
        <!-- Populated dynamically with constant @username -->
      </div>
      <div class="pm-search-wrap">
        <input
          type="text"
          class="pm-search-input"
          id="pmSearchInput"
          placeholder="Search @username or start chat…"
          oninput="renderPaperMessagesUI()"
        />
      </div>
      <div class="pm-tabs" id="pmTabsBar">
        <!-- Populated dynamically: Chats | Requests | Users -->
      </div>
      <div class="pm-list" id="pmSidebarList">
        <!-- Populated dynamically -->
      </div>
    </div>

    <!-- Right Main Chat Pane -->
    <div class="pm-main" id="pmMainPane">
      <!-- Populated dynamically -->
    </div>
  </div>
</main>

<!-- FLOATING CIRCULAR REFRESH BUTTON FOR NEWS COLUMN (ONLY CIRCULAR REFRESH ICON + SIRI GLOW) -->
<button type="button" class="fab-news-refresh" id="btnRefreshAiNews" onclick="fetchAndSyncAiTechNews(true)" title="Refresh Latest Tech &amp; AI News" aria-label="Refresh Latest Tech &amp; AI News">
  <svg class="fab-refresh-svg" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M21 12a9 9 0 0 0-15.36-6.36L3 8" />
    <path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 15.36 6.36L21 16" />
    <path d="M21 21v-5h-5" />
  </svg>
</button>

<!-- FLOATING DEVELOPER MANAGE SOURCES BUTTON (VISIBLE IN NEWS ONLY FOR MARVELIST) -->
<button type="button" class="fab-news-refresh fab-dev-sources" id="btnDevSources" onclick="openDeveloperSourcesModal()" title="Manage News Sources (@marvelist)" aria-label="Manage News Sources (@marvelist)" style="display: none;">
  <span style="font-size: 1.15rem; line-height: 1;" aria-hidden="true">📡</span>
</button>

<!-- IPHONE SIRI-STYLE ORANGE GLASS GLOW OVERLAY WHEN TOGGLING DARK MODE -->
<div id="siriThemeGlowOverlay" class="siri-theme-glow-overlay" aria-hidden="true"></div>

<!-- POST / EDIT A FLOW POPUP MODAL -->
<div class="modal-backdrop" id="composeModalBackdrop" onclick="handleComposeBackdropClick(event)">
  <div class="compose-modal-window" onclick="event.stopPropagation()">
    <div class="compose-header">
      <span class="compose-header-left" id="composeHeaderTitle">Post a Flow</span>
      <div style="display: flex; align-items: center; gap: 0.75rem;">
        <span id="composeAuthBadge" style="font-size: 0.65rem; opacity: 0.85;"></span>
        <button class="modal-close" onclick="closeComposeModal()" aria-label="Close">✕</button>
      </div>
    </div>

    <div class="compose-identity-bar" id="composeIdentityBar">
      <!-- Populated dynamically based on login state -->
    </div>

    <div class="compose-body">
      <div class="compose-draft-banner" id="composeDraftBanner" style="display:none;">
        <span id="composeDraftText">📝 Draft restored</span>
        <button type="button" class="btn-draft-clear" onclick="clearComposeDraft()">Discard draft</button>
      </div>
      <input type="text" id="postTitle" placeholder="Headline / Title (optional)" maxlength="120" />
      <textarea id="postBody" placeholder="Write anything — supports **bold**, *italic*, `code`, [link](https://…), @mentions &amp; #hashtags" maxlength="5000"></textarea>

      <div class="compose-row" style="display:flex; gap:0.55rem; flex-wrap:wrap;">
        <select id="postChannel" style="flex:1; min-width:170px;" aria-label="Choose Public Channel">
          <option value="">General Board (All Flows)</option>
        </select>
        <select id="postTag" style="flex:1; min-width:150px;" aria-label="Choose Category">
          <!-- Populated dynamically based on user role -->
        </select>
      </div>

      <!-- ATTACHMENT TOGGLES -->
      <div class="attachments-toolbar">
        <button type="button" class="btn-attach-toggle" id="toggleImgBtn" onclick="toggleAttachmentPanel('image')">
          📷 Photos (up to 4)
        </button>
        <button type="button" class="btn-attach-toggle" id="toggleVideoBtn" onclick="toggleAttachmentPanel('video')">
          🎬 Short Video
        </button>
        <button type="button" class="btn-attach-toggle" id="toggleLinkBtn" onclick="toggleAttachmentPanel('link')">
          🔗 Link Preview
        </button>
        <button type="button" class="btn-attach-toggle" id="togglePollBtn" onclick="toggleAttachmentPanel('poll')">
          📊 Poll
        </button>
      </div>

      <!-- MULTI-PHOTO GALLERY ATTACHMENT PANEL -->
      <div class="attachment-panel" id="imageAttachmentPanel">
        <div class="attachment-panel-header">
          <span>Photos (up to 4 — creates swipeable carousel)</span>
          <button type="button" class="btn-comment-del" onclick="clearImageAttachment()">Clear ✕</button>
        </div>
        <div class="image-upload-row">
          <label class="btn-file-upload" for="postImageFile">Upload Photos</label>
          <input type="file" id="postImageFile" accept="image/*" multiple style="display:none" onchange="handlePostImageFile(event)" />
          <span style="font-family: var(--mono); font-size: 0.65rem; color: var(--ink-muted);">OR</span>
          <input type="url" id="postImageUrl" placeholder="Paste image URL &amp; press Enter…" style="flex:1; min-width: 170px;" oninput="handlePostImageUrlInput()" onkeydown="if(event.key==='Enter'){event.preventDefault();addDraftImageUrl();}" />
          <button type="button" class="btn-small" onclick="addDraftImageUrl()">+ Add</button>
        </div>
        <div class="compose-img-preview-wrap" id="composeImgPreviewWrap">
          <img id="composeImgPreview" class="compose-img-preview" alt="Attachment preview" />
          <button type="button" class="btn-remove-preview" onclick="clearImageAttachment()">✕</button>
        </div>
        <div class="compose-gallery-strip" id="composeGalleryStrip"></div>
      </div>

      <!-- SHORT VIDEO ATTACHMENT PANEL -->
      <div class="attachment-panel" id="videoAttachmentPanel">
        <div class="attachment-panel-header">
          <span>Short Video (≤ 700 KB upload for cloud sync, or paste MP4/WebM URL)</span>
          <button type="button" class="btn-comment-del" onclick="clearVideoAttachment()">Clear ✕</button>
        </div>
        <div class="image-upload-row">
          <label class="btn-file-upload" for="postVideoFile">Upload Clip</label>
          <input type="file" id="postVideoFile" accept="video/mp4,video/webm,video/quicktime,video/*" style="display:none" onchange="handlePostVideoFile(event)" />
          <span style="font-family: var(--mono); font-size: 0.65rem; color: var(--ink-muted);">OR</span>
          <input type="url" id="postVideoUrl" placeholder="Paste direct .mp4 / .webm URL…" style="flex:1; min-width:170px;" oninput="handlePostVideoUrlInput()" />
        </div>
        <video id="composeVideoPreview" class="compose-video-preview" controls playsinline muted></video>
      </div>

      <!-- LINK ATTACHMENT PANEL WITH LIVE PREVIEW -->
      <div class="attachment-panel" id="linkAttachmentPanel">
        <div class="attachment-panel-header">
          <span>Link Attachment &amp; Rich Preview</span>
          <button type="button" class="btn-comment-del" onclick="clearLinkAttachment()">Clear ✕</button>
        </div>
        <div style="display:flex; gap:0.45rem; flex-wrap:wrap;">
          <input type="url" id="postLinkUrl" placeholder="https://example.com/article" maxlength="500" style="flex:1; min-width:180px;" onchange="fetchDraftLinkPreview()" />
          <button type="button" class="btn-small" id="btnFetchLinkPreview" onclick="fetchDraftLinkPreview()">Fetch Preview</button>
        </div>
        <input type="text" id="postLinkTitle" placeholder="Link label or headline (optional)" maxlength="100" />
        <div id="composeLinkPreviewBox"></div>
      </div>

      <!-- POLL ATTACHMENT PANEL -->
      <div class="attachment-panel" id="pollAttachmentPanel">
        <div class="attachment-panel-header">
          <span>Create Interactive Poll</span>
          <button type="button" class="btn-comment-del" onclick="clearPollAttachment()">Clear ✕</button>
        </div>
        <input type="text" id="postPollQuestion" placeholder="Poll question (optional — uses title if blank)" maxlength="140" />
        <div id="pollBuilderOptions" style="display:flex; flex-direction:column; gap:0.42rem;">
          <div class="poll-builder-row"><input type="text" class="poll-opt-input" placeholder="Option 1" maxlength="80" /></div>
          <div class="poll-builder-row"><input type="text" class="poll-opt-input" placeholder="Option 2" maxlength="80" /></div>
        </div>
        <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem; flex-wrap:wrap; margin-top:0.15rem;">
          <button type="button" class="btn-small" onclick="addPollOptionInput()">+ Add option</button>
          <select id="postPollDuration" aria-label="Poll Duration" style="min-width:130px;">
            <option value="24">24 hours</option>
            <option value="72" selected>3 days</option>
            <option value="168">7 days</option>
            <option value="0">No expiry</option>
          </select>
        </div>
      </div>

      <div class="compose-actions-row">
        <button type="button" class="btn-small" onclick="closeComposeModal()">Cancel</button>
        <button class="btn-post" id="submitBtn" onclick="submitPost()">Publish Flow →</button>
      </div>
    </div>
  </div>
</div>

<!-- LOGIN / REGISTER / PROFILE WINDOW MODAL -->
<div class="modal-backdrop" id="authModalBackdrop" onclick="handleBackdropClick(event)">
  <div class="modal-window" onclick="event.stopPropagation()">
    <div class="modal-header">
      <span id="authModalTitle">Paper Flow Account</span>
      <button class="modal-close" onclick="closeAuthModal()" aria-label="Close">✕</button>
    </div>

    <div class="modal-tabs" id="authModalTabs">
      <button class="modal-tab active" id="tabLoginBtn" onclick="switchAuthTab('login')">Sign In</button>
      <button class="modal-tab" id="tabRegisterBtn" onclick="switchAuthTab('register')">Create Account</button>
    </div>

    <div class="modal-body">
      <div class="modal-note" id="authModalNote">
        🔒 Sign in securely with Google to post, reply, bookmark, and send encrypted Paper Messages. Your private data stays visible only to you.
      </div>

      <div class="modal-error" id="authModalError"></div>

      <button type="button" class="btn-modal-submit" id="authGoogleSignInBtn" onclick="handleGoogleSignIn()" style="margin-bottom: 0.75rem;">Continue with Google →</button>

      <!-- USERNAME FIELD (used in Edit Profile / handle setup) -->
      <div class="form-field" id="fieldUsernameWrap" style="display: none;">
        <label for="authUsername">Display Handle</label>
        <input type="text" id="authUsername" placeholder="e.g. arnav_sri" maxlength="24" autocomplete="username" />
      </div>

      <!-- PASSWORD FIELD (hidden when using Google Sign-In) -->
      <div class="form-field" id="fieldPasswordWrap" style="display: none;">
        <label for="authPassword">Password</label>
        <input type="password" id="authPassword" placeholder="Enter your password" maxlength="64" autocomplete="current-password" />
      </div>

      <!-- PROFILE PICTURE PICKER (FOR REGISTER & EDIT PROFILE) -->
      <div class="form-field" id="fieldAvatarWrap" style="display: none;">
        <label>Profile Picture (Optional)</label>
        <div class="avatar-picker-box">
          <div class="avatar avatar-lg" id="authAvatarPreview">?</div>
          <div class="avatar-picker-controls">
            <div class="avatar-picker-btns">
              <label class="btn-file-upload" for="authAvatarFile">Upload Photo</label>
              <input type="file" id="authAvatarFile" accept="image/*" style="display:none" onchange="handleAvatarFileSelect(event)" />
              <button type="button" class="btn-small" onclick="clearAuthAvatar()">Remove</button>
            </div>
            <input type="url" id="authAvatarUrl" placeholder="Or paste image URL (https://…)" oninput="handleAvatarUrlInput()" style="font-size: 0.78rem; padding: 0.35rem 0.5rem;" />
          </div>
        </div>
      </div>

      <!-- OPTIONAL ABOUT / BIO SECTION (FOR REGISTER & EDIT PROFILE) -->
      <div class="form-field" id="fieldBioWrap" style="display: none;">
        <label for="authUserBio">About / Bio (Optional)</label>
        <textarea id="authUserBio" placeholder="Tell people a bit about yourself (optional — you can edit this anytime)…" maxlength="300"></textarea>
      </div>

      <button class="btn-modal-submit" id="authSubmitBtn" onclick="handleAuthSubmit()" style="display: none;">Save Profile →</button>
    </div>
  </div>
</div>

<!-- USER PROFILE VIEW MODAL (OPENED BY CLICKING PROFILE IN FLOW OR REPLY) -->
<div class="modal-backdrop" id="userProfileModalBackdrop" onclick="handleUserProfileBackdropClick(event)">
  <div class="modal-window" onclick="event.stopPropagation()">
    <div class="modal-header">
      <span id="userProfileModalHeader">User Profile</span>
      <button class="modal-close" onclick="closeUserProfileModal()" aria-label="Close">✕</button>
    </div>
    <div class="modal-body" id="userProfileModalBody">
      <!-- Populated dynamically when a profile is clicked -->
    </div>
  </div>
</div>

<!-- SHARE FLOW SNAPSHOT POPUP PANEL -->
<div class="modal-backdrop" id="shareFlowModalBackdrop" onclick="handleShareModalBackdropClick(event)">
  <div class="share-modal-window" onclick="event.stopPropagation()">
    <div class="modal-header">
      <span>↗ Share Flow Snapshot</span>
      <button class="modal-close" onclick="closeShareFlowModal()" aria-label="Close">✕</button>
    </div>
    <div class="share-modal-body">
      <div class="share-snapshot-preview-wrap">
        <img id="shareSnapshotPreviewImg" class="share-snapshot-preview-img" src="" alt="Flow Snapshot Preview" onclick="if(this.src) openLightbox(this.src)" title="Tap to view full-resolution snapshot" />
      </div>
      <button type="button" class="btn-share-primary-sheet" id="btnShareNativeSheet" onclick="triggerNativeShareFromModal()">
        <span>📲</span>
        <span>Share Snapshot &amp; Link to Apps</span>
      </button>
      <div class="share-quick-grid">
        <button type="button" class="btn-share-target" onclick="downloadCurrentShareSnapshot()">
          <span>🖼</span>
          <span>Save Snapshot PNG</span>
        </button>
        <button type="button" class="btn-share-target" onclick="copyCurrentShareLink()">
          <span>🔗</span>
          <span>Copy Website Link</span>
        </button>
        <button type="button" class="btn-share-target" onclick="shareToExternalApp('whatsapp')">
          <span>💬</span>
          <span>WhatsApp</span>
        </button>
        <button type="button" class="btn-share-target" onclick="shareToExternalApp('telegram')">
          <span>✈️</span>
          <span>Telegram</span>
        </button>
      </div>
    </div>
  </div>
</div>

<!-- DEVELOPER MANAGE NEWS SOURCES MODAL (@marvelist ONLY) -->
<div class="modal-backdrop" id="developerSourcesModalBackdrop" onclick="handleDeveloperSourcesBackdropClick(event)">
  <div class="modal-window dev-sources-modal-window" onclick="event.stopPropagation()">
    <div class="modal-header">
      <div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">
        <span style="font-weight:700;">📡 Manage News Sources</span>
        <span class="dev-source-banner-badge">⚡ @marvelist</span>
      </div>
      <button class="modal-close" onclick="closeDeveloperSourcesModal()" aria-label="Close">✕</button>
    </div>
    <div class="dev-sources-body" id="devSourcesModalBody">
      <!-- Populated dynamically via renderDeveloperSourcesUI -->
    </div>
  </div>
</div>

<!-- HOTTIES 18+ MANDATORY AGE VERIFICATION MODAL -->
<div class="modal-backdrop" id="hottiesAgeVerificationModalBackdrop" onclick="handleHottiesAgeBackdropClick(event)">
  <div class="modal-window age-verification-modal-window" onclick="event.stopPropagation()">
    <div class="modal-header age-modal-header">
      <div style="display:flex; align-items:center; gap:0.6rem;">
        <span class="age-icon-badge">🔞</span>
        <span style="font-weight:700; font-size:1.05rem;">Age Verification Required</span>
      </div>
      <button class="modal-close" onclick="declineHottiesAgeVerification()" aria-label="Exit category" title="Exit to All News">✕</button>
    </div>
    <div class="age-modal-body">
      <div class="age-warning-banner">
        <div class="age-warning-icon">⚠️</div>
        <div class="age-warning-text">
          <strong>18+ Restricted Section:</strong> You are requesting access to the <strong>Hotties &amp; Glamour</strong> category.
        </div>
      </div>

      <div class="age-modal-description">
        <p>This category contains unmoderated celebrity glamour, adult entertainment coverage, mature culture, and lifestyle imagery intended solely for consenting adults.</p>
        <p>You must confirm you are at least <strong>18 years of age</strong> (or the age of legal majority in your jurisdiction) before any content in this section can be displayed.</p>
      </div>

      <div class="age-modal-actions">
        <button type="button" class="btn-age-confirm" id="btnConfirmAge18" onclick="confirmHottiesAgeVerification()">
          <span>🔞 I am 18+ · Enter Category</span>
        </button>
        <button type="button" class="btn-age-decline" onclick="declineHottiesAgeVerification()">
          <span>← Exit to All News</span>
        </button>
      </div>
      
      <div class="age-modal-disclaimer">
        Your confirmation will be saved for this device. Content will remain hidden until verified.
      </div>
    </div>
  </div>
</div>

<!-- CREATE PUBLIC CHANNEL MODAL -->
<div class="modal-backdrop" id="createChannelModalBackdrop" onclick="handleCreateChannelBackdropClick(event)">
  <div class="modal-window" onclick="event.stopPropagation()">
    <div class="modal-header">
      <span>Create Public Channel</span>
      <button class="modal-close" onclick="closeCreateChannelModal()" aria-label="Close">✕</button>
    </div>
    <div class="modal-body" style="display:flex; flex-direction:column; gap:0.85rem;">
      <div class="modal-error" id="createChannelError"></div>
      <div class="form-field">
        <label for="newChannelName">Channel Name</label>
        <input type="text" id="newChannelName" placeholder="e.g. Indie Photography or GTA 6 Hub" maxlength="48" oninput="syncNewChannelSlugPreview()" />
      </div>
      <div class="form-field">
        <label for="newChannelSlug">Public Handle</label>
        <div style="display:flex; align-items:center; gap:0.35rem;">
          <span style="font-family:var(--mono); font-size:0.82rem; color:var(--ink-muted); font-weight:700;">c/</span>
          <input type="text" id="newChannelSlug" placeholder="indie-photography" maxlength="28" style="flex:1;" oninput="this.dataset.manualEdit='1'" />
        </div>
      </div>
      <div class="form-field">
        <label for="newChannelTagline">Short Tagline</label>
        <input type="text" id="newChannelTagline" placeholder="What do people share and follow here?" maxlength="110" />
      </div>
      <div class="form-field">
        <label for="newChannelDesc">About &amp; Description</label>
        <textarea id="newChannelDesc" placeholder="Describe your channel, topics, or weekly threads…" maxlength="360" style="min-height:72px;"></textarea>
      </div>
      <div class="form-field">
        <label>Icon &amp; Accent Color</label>
        <div class="channel-icon-presets" id="newChannelIconPresets">
          <button type="button" class="channel-icon-preset-btn active" onclick="pickNewChannelIcon('✦', this)">✦</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('🎮', this)">🎮</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('🎬', this)">🎬</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('📷', this)">📷</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('⚡', this)">⚡</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('🎵', this)">🎵</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('🔭', this)">🔭</button>
          <button type="button" class="channel-icon-preset-btn" onclick="pickNewChannelIcon('💬', this)">💬</button>
        </div>
        <div class="channel-accent-swatches" id="newChannelAccentSwatches" style="margin-top:0.5rem;">
          <button type="button" class="channel-accent-swatch active" style="background:#c84b2f;" onclick="pickNewChannelAccent('#c84b2f', this)" aria-label="Terracotta"></button>
          <button type="button" class="channel-accent-swatch" style="background:#ea580c;" onclick="pickNewChannelAccent('#ea580c', this)" aria-label="Orange"></button>
          <button type="button" class="channel-accent-swatch" style="background:#dc2626;" onclick="pickNewChannelAccent('#dc2626', this)" aria-label="Crimson"></button>
          <button type="button" class="channel-accent-swatch" style="background:#2563eb;" onclick="pickNewChannelAccent('#2563eb', this)" aria-label="Cobalt"></button>
          <button type="button" class="channel-accent-swatch" style="background:#0d9488;" onclick="pickNewChannelAccent('#0d9488', this)" aria-label="Teal"></button>
          <button type="button" class="channel-accent-swatch" style="background:#7c3aed;" onclick="pickNewChannelAccent('#7c3aed', this)" aria-label="Violet"></button>
          <button type="button" class="channel-accent-swatch" style="background:#334155;" onclick="pickNewChannelAccent('#334155', this)" aria-label="Slate"></button>
        </div>
      </div>
      <div class="form-field">
        <label for="newChannelRules">Channel Rules (optional, one per line)</label>
        <textarea id="newChannelRules" placeholder="Be respectful&#10;Credit original creators" maxlength="400" style="min-height:62px;"></textarea>
      </div>
      <div style="display:flex; gap:0.6rem; justify-content:flex-end; margin-top:0.25rem;">
        <button type="button" class="btn-small" onclick="closeCreateChannelModal()">Cancel</button>
        <button type="button" class="btn-modal-submit" id="btnSubmitNewChannel" style="width:auto; padding:0.58rem 1.2rem;" onclick="submitCreateChannel()">Create Channel →</button>
      </div>
    </div>
  </div>
</div>

<!-- IMAGE LIGHTBOX -->
<div class="lightbox-backdrop" id="lightboxBackdrop" onclick="closeLightbox()">
  <img id="lightboxImg" src="" alt="Full size attachment" />
</div>

<!-- NATIVE APP FLOATING LIQUID GLASS TASKBAR DOCK -->
<nav class="app-bottom-nav" id="appBottomNav" aria-label="App Navigation">
  <div class="liquid-glass-caustic" aria-hidden="true"></div>
  <div class="liquid-glass-pill" id="liquidNavPill" aria-hidden="true"></div>
  <button type="button" class="app-nav-item active" id="appNavBoard" data-nav="board" data-color="#f59e0b" onclick="switchViewMode('board', 'all')">
    <span class="app-nav-icon">📋</span>
    <span class="app-nav-label">Board</span>
  </button>
  <button type="button" class="app-nav-item" id="appNavNews" data-nav="news" data-color="#06b6d4" onclick="openNewsColumn()">
    <span class="app-nav-icon">📰</span>
    <span class="app-nav-label">News</span>
  </button>
  <div class="app-nav-post-wrap">
    <button type="button" class="app-nav-post-btn" id="appNavPostBtn" onclick="openComposeModal()" title="Post a Flow" aria-label="Post a Flow">
      <span class="app-nav-post-icon">+</span>
      <span class="app-nav-post-liquid-ring" aria-hidden="true"></span>
    </button>
  </div>
  <button type="button" class="app-nav-item" id="appNavReplies" data-nav="replies" data-color="#a855f7" onclick="switchViewMode('replies')">
    <span class="app-nav-icon">🔔</span>
    <span class="app-nav-label">Activity</span>
    <span class="app-nav-badge" id="appNavCountReplies">0</span>
  </button>
  <button type="button" class="app-nav-item" id="appNavMessages" data-nav="messages" data-color="#10b981" onclick="switchViewMode('messages')">
    <span class="app-nav-icon">🔒</span>
    <span class="app-nav-label">Messages</span>
    <span class="app-nav-badge" id="appNavCountMessages">0</span>
  </button>
</nav>

<div class="toast" id="toast"></div>

<!-- Firebase SDK (modular via CDN) -->
