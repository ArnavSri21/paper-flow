  // ── Rust WebAssembly Engine (paperflow_web.wasm) ────────────────────────────
  const _pfEnc = new TextEncoder();
  const _pfDec = new TextDecoder();
  let _pfWasm = null;
  window.pfWasmReady = false;
  window.pfWasmVersion = '';

  function pfWasmCall(op, arg) {
    if (!_pfWasm) return null;
    try {
      const ob = _pfEnc.encode(op);
      const ab = _pfEnc.encode(arg == null ? '' : String(arg));
      const opPtr = _pfWasm.pf_alloc(ob.length);
      const argPtr = _pfWasm.pf_alloc(ab.length);
      if (ob.length) new Uint8Array(_pfWasm.memory.buffer, opPtr, ob.length).set(ob);
      if (ab.length) new Uint8Array(_pfWasm.memory.buffer, argPtr, ab.length).set(ab);
      const resPtr = _pfWasm.pf_exec(opPtr, ob.length, argPtr, ab.length);
      const resLen = _pfWasm.pf_result_len();
      const out = resLen ? _pfDec.decode(new Uint8Array(_pfWasm.memory.buffer, resPtr, resLen)) : '';
      _pfWasm.pf_dealloc(opPtr, ob.length);
      _pfWasm.pf_dealloc(argPtr, ab.length);
      return out;
    } catch (e) {
      return null;
    }
  }
  window.pfWasmCall = pfWasmCall;

  (async function loadPaperFlowRustWasm() {
    const candidates = ['./wasm/paperflow_web.wasm', '/wasm/paperflow_web.wasm', '/public/wasm/paperflow_web.wasm'];
    for (const url of candidates) {
      try {
        let inst = null;
        if (typeof WebAssembly.instantiateStreaming === 'function') {
          try {
            const resp = await fetch(url);
            if (!resp.ok) continue;
            const res = await WebAssembly.instantiateStreaming(resp.clone(), {});
            inst = res.instance;
          } catch (_) {
            const resp = await fetch(url);
            if (!resp.ok) continue;
            const buf = await resp.arrayBuffer();
            const res = await WebAssembly.instantiate(buf, {});
            inst = res.instance;
          }
        } else {
          const resp = await fetch(url);
          if (!resp.ok) continue;
          const buf = await resp.arrayBuffer();
          const res = await WebAssembly.instantiate(buf, {});
          inst = res.instance;
        }
        if (inst && inst.exports && typeof inst.exports.pf_exec === 'function') {
          _pfWasm = inst.exports;
          window.pfWasmReady = true;
          window.pfWasmVersion = pfWasmCall('version', '') || 'paperflow-web-wasm';
          return;
        }
      } catch (e) {}
    }
  })();

  // Load Framer Motion lazily & non-blockingly so a missing/unreachable vendor script never prevents Firebase or the app from booting
  let fmAnimate = null;
  let fmStagger = null;
  (async function loadFramerMotionOptional() {
    const candidates = ['./vendor/framer-motion.js', '/vendor/framer-motion.js', '/public/vendor/framer-motion.js'];
    for (const url of candidates) {
      try {
        const mod = await import(url);
        if (mod && typeof mod.animate === 'function' && typeof mod.stagger === 'function') {
          fmAnimate = mod.animate;
          fmStagger = mod.stagger;
          if (window.pfFramerMotion) {
            window.pfFramerMotion.animate = fmAnimate;
            window.pfFramerMotion.stagger = fmStagger;
          }
          return;
        }
      } catch (e) {}
    }
  })();
  import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
  import {
    getFirestore, collection, addDoc, onSnapshot,
    query, orderBy, limit, deleteDoc, doc, getDoc, setDoc, serverTimestamp
  } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

  // ── CONFIG ──────────────────────────────────────────────────────────────────
  const firebaseConfig = {
    apiKey: "AIzaSyCgbmVn3jqSpb4ccULRZVcxzcB9xtwJ9_E",
    authDomain: "memo-board-4d45b.firebaseapp.com",
    projectId: "memo-board-4d45b",
    storageBucket: "memo-board-4d45b.firebasestorage.app",
    messagingSenderId: "111595270485",
    appId: "1:111595270485:web:223b841fdbe6fa53787fdc",
    measurementId: "G-NPX6SM4FV7",
    firestoreDatabaseId: "ai-studio-paperflow-6f884be4-ecb1-4acb-add7-794d30f6ab14"
  };

  const app = initializeApp(firebaseConfig);
  // Connect to default Firestore database where all existing user flows and profiles reside
  const db  = getFirestore(app);
  const postsCol = collection(db, "posts");

  // ── DEVELOPER ACCOUNT CHECK (MARVELIST) ─────────────────────────────────────
  const DEVELOPER_USERNAME_LOWER = 'marvelist';

  function isDeveloperUser(usernameOrLower) {
    return String(usernameOrLower || '').trim().toLowerCase() === DEVELOPER_USERNAME_LOWER;
  }

  // ── LOCAL POST CACHE & QUOTA CIRCUIT BREAKER ──────────────────────────────────
  const CACHED_BOARD_POSTS_KEY = 'pf_cached_board_posts';
  const DELETED_POST_IDS_KEY = 'pf_deleted_post_ids_v1';
  const FIRESTORE_QUOTA_COOLDOWN_KEY = 'pf_firestore_quota_cooldown_until_v1';
  let isFirestoreQuotaExhausted = false;
  let unsubscribePostsSnapshot = null;
  let quotaCooldownRetryTimer = null;
  let firestoreConnectWatchdog = null;
  let pendingDeleteConfirmTimer = null;

  function loadDeletedPostIdsSet() {
    try {
      const raw = localStorage.getItem(DELETED_POST_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr.map(String));
      }
    } catch (e) {}
    return new Set();
  }
  const deletedPostIdsSet = loadDeletedPostIdsSet();

  function saveDeletedPostIdsSet() {
    try {
      const list = Array.from(deletedPostIdsSet).slice(-300);
      localStorage.setItem(DELETED_POST_IDS_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function removePostFromLocalCaches(postId) {
    if (!postId) return;
    allPosts = (allPosts || []).filter(p => p && p.id !== postId);
    cardDomCache.delete(postId);
    if (localStarredSet && localStarredSet.has(postId)) {
      localStarredSet.delete(postId);
      saveLocalStarredSet();
    }
    removePostFromPhoneStorage(postId);
    delete likesByPost[postId];
    delete commentsByPost[postId];
    delete pinnedPostsMap[postId];
    delete reportsByPost[postId];
    saveCachedBoardPosts(allPosts);
  }

  function isQuotaError(err) {
    const errStr = String(err?.message || err?.code || err || '').toLowerCase();
    return err?.code === 'resource-exhausted' ||
           err?.code === 429 ||
           errStr.includes('resource-exhausted') ||
           errStr.includes('quota') ||
           errStr.includes('backoff delay');
  }

  function getQuotaCooldownRemainingMs() {
    try {
      const until = Number(localStorage.getItem(FIRESTORE_QUOTA_COOLDOWN_KEY) || 0);
      return until > Date.now() ? (until - Date.now()) : 0;
    } catch (e) {
      return 0;
    }
  }

  async function loadServerBoardCacheFallback() {
    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/board-cache`);
      if (!res.ok) return;
      const data = await res.json();
      if (data && Array.isArray(data.items) && data.items.length > 0) {
        const merged = new Map();
        HISTORICAL_BOARD_POSTS.forEach(p => {
          if (p && p.id && !deletedPostIdsSet.has(p.id)) merged.set(p.id, p);
        });
        (allPosts || []).forEach(p => {
          if (p && p.id && !deletedPostIdsSet.has(p.id)) merged.set(p.id, p);
        });
        data.items.forEach(p => {
          if (p && p.id && !deletedPostIdsSet.has(p.id) && !p.isAiNews && p.docType !== 'ai_news') merged.set(p.id, p);
        });
        allPosts = Array.from(merged.values());
        saveCachedBoardPosts(allPosts);
        const boardFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news').length;
        setStatus('quota', `Offline Cache — ${boardFlowsCount} flows loaded`);
        if (typeof renderAll === 'function') renderAll();
      }
    } catch (e) {}
  }

  function markFirestoreQuotaExhausted(cooldownMs = 5 * 60 * 1000) {
    isFirestoreQuotaExhausted = true;
    try {
      localStorage.setItem(FIRESTORE_QUOTA_COOLDOWN_KEY, String(Date.now() + cooldownMs));
    } catch (e) {}
    if (syncUserDbFirestoreTimeout) {
      clearTimeout(syncUserDbFirestoreTimeout);
      syncUserDbFirestoreTimeout = null;
    }
    if (unsubscribePostsSnapshot) {
      try { unsubscribePostsSnapshot(); } catch (e) {}
      unsubscribePostsSnapshot = null;
    }
    loadServerBoardCacheFallback().catch(() => {});
    if (!quotaCooldownRetryTimer) {
      quotaCooldownRetryTimer = setTimeout(() => {
        quotaCooldownRetryTimer = null;
        try { localStorage.removeItem(FIRESTORE_QUOTA_COOLDOWN_KEY); } catch (e) {}
        isFirestoreQuotaExhausted = false;
        if (typeof attachPostsRealtimeListener === 'function') {
          attachPostsRealtimeListener();
        }
      }, Math.min(Math.max(cooldownMs, 60000), 15 * 60 * 1000));
    }
  }

  // Authentic previous flows created by Marvelist (Arnav Srivastava), Arshpreet, and the community
  const HISTORICAL_BOARD_POSTS = [
    {
      id: "TZf0vk3WRATqyASdAaSK",
      title: "Computer Science",
      body: "A really interesting video I found on yt.",
      tag: "opinion",
      alias: "Marvelist",
      authorUsername: "marvelist",
      authorAvatar: "",
      authorBio: "I am Arnav Srivastava, the developer of this website and obsidian Sudoku.",
      ownerToken: "user:marvelist",
      linkUrl: "https://youtu.be/nXnG7sJz-Uk?si=UifJXdAZ9Sz_8WWd",
      linkTitle: "check this out",
      imageUrl: null,
      customCategory: null,
      docType: "post",
      isAiNews: false,
      ts: 1793709151093,
      createdAt: 1793709151093
    },
    {
      id: "ebGzSIMmwWbwKJqAHnkm",
      title: "UPDATE",
      body: "News related to tech and AI now available on PaperFlow. The short news summarized using AI and updates regularly, to keep you connected to what's happening in the world around you.",
      tag: "other",
      customCategory: "updates",
      alias: "Marvelist",
      authorUsername: "marvelist",
      authorAvatar: "",
      authorBio: "I am Arnav Srivastava, the developer of this website and obsidian Sudoku.",
      ownerToken: "user:marvelist",
      imageUrl: null,
      linkUrl: null,
      linkTitle: null,
      docType: "post",
      isAiNews: false,
      ts: 1793337819185,
      createdAt: 1793337819185
    },
    {
      id: "lW1R6g7A1FHW1073Ja9j",
      title: "Website Redesign",
      body: "~Added a sign-in system with anonymous usernames(No email or phone no. required)\n~A brand new task bar\n~An all new side panel.\n~An ability to add images and links.\n~A star button to keep your favourite flows in one place.(In the side panel.)\n~A like button to know what other people love.\n~A reply button to give your opinion to other fellow flowers.\n~A pop-up post button to declutter the design.\n~A search button to easily find your flow.\n~An about section for every User.\n~An about section about the website.(In the side panel)\n~A dark mode(Toggle in the side panel.)\n~The Game corner moved to the side panel.\n~A seamless filter by category option.\n~Notication alerts. \n~ A messaging feature\n\nThese are the all new features added. Please give us your suggestions below in the reply section of this flow.\nThank you.",
      tag: "other",
      customCategory: "updates",
      alias: "Marvelist",
      authorUsername: "marvelist",
      authorAvatar: "",
      authorBio: "I am Arnav Srivastava, the developer of this website and obsidian Sudoku.",
      ownerToken: "user:marvelist",
      imageUrl: null,
      linkUrl: null,
      linkTitle: null,
      editedAt: 1792649942494,
      docType: "post",
      isAiNews: false,
      ts: 1792649942772,
      createdAt: 1792649942772
    },
    {
      id: "vV8QynL8hTYt6GnWBU0x",
      title: "Obsidian Sudoku 🌋",
      body: "The new Sudoku game is live. Try it out and leave your review below⬇️.",
      tag: "other",
      alias: "Arnav Srivastava",
      authorUsername: "marvelist",
      authorAvatar: "",
      authorBio: "I am Arnav Srivastava, the developer of this website and obsidian Sudoku.",
      docType: "post",
      isAiNews: false,
      ts: 1792494974407,
      createdAt: 1792494974407
    },
    {
      id: "6RTeQC2vXmGyHxqtZF9u",
      title: null,
      body: "Obsidian Sudoku⭐️⭐️⭐️⭐️⭐️",
      tag: "other",
      alias: "Anonymous",
      docType: "post",
      isAiNews: false,
      ts: 1792498690569,
      createdAt: 1792498690569
    },
    {
      id: "EZuMmpbJAWEEBH4vyXvU",
      title: "Happy baisakhi",
      body: "Good morning everyone, respected Sisters, teachers and my dear friends.\n\nBaisakhi is a festival that holds profound cultural and historical significance across India, particularly in the vibrant state of Punjab. Falling on the first day of the month of Vaisakh, it marks the beginning of the solar New Year and the arrival of the spring harvest.\n\nFor the farming community, Baisakhi is a day of immense gratitude. After months of hard labor, the golden fields of wheat are ready for harvest. It is a time of joy and fulfillment, celebrated with traditional folk dances like Bhangra and Gidda, symbolizing the rhythm of life and the bounty of nature.\n\nBeyond the agricultural celebrations, Baisakhi carries a deep spiritual legacy. In 1699, on this very day, the tenth Sikh Guru, Shri Guru Gobind Singh Ji, established the Khalsa Panth. He transformed the community into a fellowship of \"Saint-Soldiers,\" dedicated to the principles of equality, justice, and unwavering courage. This historical event brought a powerful shift in society, teaching us that true strength lies in standing up for the oppressed and living with integrity.\n\nBaisakhi is not just about the festivities; it is about a fresh start and the spirit of selfless service. Whether it is in our studies or our personal lives, let us strive to harvest the best versions of ourselves.\n\nWishing you all a very happy and a prosperous Baisakhi.",
      tag: "other",
      alias: "Arshpreet",
      docType: "post",
      isAiNews: false,
      ts: 1781201230520,
      createdAt: 1781201230520
    },
    {
      id: "o0Xf1BIukHV2gAraA1QP",
      title: "Welcome to Paper Flow",
      body: "Post anything without any JudgementGo ahead and post whatever you want, no judgment here!",
      tag: "other",
      customCategory: "updates",
      alias: "Arnav Srivastava (Developer)",
      authorUsername: "marvelist",
      authorAvatar: "",
      docType: "post",
      isAiNews: false,
      ts: 1781200720388,
      createdAt: 1781200720388
    }
  ];

  function loadInitialCachedBoardPosts() {
    const postMap = new Map();
    // 1. Seed with the authentic historical flows first (respecting user deletions)
    HISTORICAL_BOARD_POSTS.forEach(p => {
      if (p && p.id && !deletedPostIdsSet.has(p.id)) postMap.set(p.id, p);
    });

    // 2. Overlay any cached posts from localStorage
    try {
      const raw = localStorage.getItem(CACHED_BOARD_POSTS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          parsed.forEach(p => {
            if (p && p.id && !deletedPostIdsSet.has(p.id) && !p.isAiNews) postMap.set(p.id, p);
          });
        }
      }
    } catch (e) {}

    // 3. Overlay any starred flows archived in localStorage or Phone Storage
    try {
      const starredMap = loadStarredPostsArchiveMap();
      if (starredMap && typeof starredMap === 'object') {
        Object.values(starredMap).forEach(p => {
          if (p && p.id && !deletedPostIdsSet.has(p.id) && !p.isAiNews) postMap.set(p.id, p);
        });
      }
    } catch (e) {}

    return Array.from(postMap.values());
  }

  function saveCachedBoardPosts(posts) {
    try {
      if (Array.isArray(posts)) {
        localStorage.setItem(CACHED_BOARD_POSTS_KEY, JSON.stringify(posts.slice(0, 100)));
      }
    } catch (e) {}
  }

  // ── STATE ───────────────────────────────────────────────────────────────────
  let allPosts = loadInitialCachedBoardPosts();
  let usersDirectory = {};   // usernameLower -> { username, usernameLower, avatar, bio }
  let likesByPost = {};      // postId -> Array<{ docId, actorKey, alias }>
  let starsByPost = {};      // postId -> Array<{ docId, actorKey, alias }>
  let commentsByPost = {};   // postId -> Array<{ docId, author, authorUsername, authorAvatar, ownerToken, text, createdAt }>
  let pinnedPostsMap = {};   // postId -> { docId, pinnedAt }
  let reportsByPost = {};    // postId -> Array<{ docId, postId, actorKey, reporterUsername, reason, flowTitleSnapshot, flowBodySnapshot, flowAuthorSnapshot, createdAt }>
  let autoRemovedPostIds = new Set(); // postIds already auto-removed after >3 reports
  let msgRequestsByPair = {}; // pairKey -> { docId, pairKey, fromUser, fromDisplay, toUser, toDisplay, status, blockedBy, encryptedNote, updatedAt }
  let paperMessagesByPair = {}; // pairKey -> Array<{ docId, pairKey, fromUser, fromDisplay, toUser, toDisplay, encryptedBody, isRequestNote, createdAt }>
  let pmTypingByPair = {};      // pairKey -> { [userLower]: updatedAt }
  let pmReceiptsByPair = {};    // pairKey -> { [userLower]: lastReadAt }
  let _pmLastTypingEmitAt = 0;
  let _pmTypingClearTimer = null;
  let _pmLastReadSentByPair = {};
  let inlineNewsSearch = '';
  let inlineBookmarkSearch = '';
  let _lastRenderedViewKey = '';
  let decryptedTextCache = {}; // docId -> plaintext preview string
  let decryptedMetaCache = {}; // docId -> { text, reply, img }
  let pmReactionsByMsg = {};   // msgDocId -> { [userLower]: emoji }
  let pmPinnedPeersSet = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem('paperflow_pm_pins_v1') || '[]');
      return new Set(Array.isArray(saved) ? saved.map(x => String(x || '').toLowerCase()).filter(Boolean) : []);
    } catch (_) { return new Set(); }
  })();
  let activePmReplyTarget = null; // { docId, from, preview }
  let activePmEditTarget = null;  // { docId, peerLower }
  let pendingPmPhotoData = '';    // compressed JPEG data URL
  let activePmThreadSearch = '';
  let isPmThreadSearchOpen = false;
  let openPmReactionPickerDocId = null;
  let pendingPmUnsendDocId = null;
  const PM_QUICK_REACTIONS = ['❤️', '👍', '😂', '🔥', '😮', '🙏'];
  const POST_DRAFT_KEY = 'paperflow_post_draft_v1';
  const FEED_DENSITY_KEY = 'paperflow_density_v1';
  let _draftSaveTimer = null;
  let activeChatPeerLower = null; // currently selected usernameLower in Paper Messages
  let activePmTab = 'chats'; // 'chats' | 'requests' | 'users'
  let isPmChatMenuOpen = false;
  let openCardMoreMenuId = null;
  let activeFilter = 'all';
  let activeViewMode = 'board'; // 'board' | 'my-flows' | 'starred' | 'replies' | 'messages' | 'reports'
  let aiTechNewsItems = [];
  let firestoreAiNewsMap = {};
  let aiNewsLastUpdated = 0;
  let aiNewsLastSyncWasFresh = false;
  let isRefreshingAiNews = false;
  let newsDateSortOrder = 'newest'; // 'newest' | 'oldest'
  let newsSortMode = (() => {
    try {
      const saved = localStorage.getItem('pf_news_sort_mode');
      return saved === 'date' ? 'date' : 'personalized';
    } catch (e) {
      return 'personalized';
    }
  })();
  const AI_NEWS_CACHE_KEY = 'paperflow_ai_tech_news_cache_v4';
  let searchQuery = '';
  let isSearchBubbleOpen = false;
  let openCommentsSet = new Set();
  let expandedFlowsSet = new Set();
  let pendingDeleteConfirmId = null;
  let editingPostId = null;

  // Attachment draft state
  let draftImageData = '';

  // Auth modal state: 'login' | 'register' | 'profile'
  let authMode = 'login';
  let draftAvatarData = '';

  // Current Logged-In User & Theme (persisted in localStorage)
  const SESSION_KEY = 'paperflow_session_user_v1';
  const GUEST_TOKEN_KEY = 'paperflow_guest_token_v1';
  const DARK_MODE_KEY = 'paperflow_dark_mode_v1';
  const LOCAL_STARS_PREFIX = 'paperflow_starred_v1_';
  const LOCAL_LIKED_NEWS_PREFIX = 'paperflow_liked_news_v1_';
  const STARRED_ARCHIVE_PREFIX = 'paperflow_starred_archive_v2_';
  const USER_NEWS_DB_PREFIX = 'paperflow_user_news_db_v1_';

  let currentUser = loadSessionUser();
  const guestToken = getOrCreateGuestToken();
  let localStarredSet = loadLocalStarredSet();
  let localLikedNewsSet = loadLocalLikedNewsSet();
  let starredPostsArchiveMap = loadStarredPostsArchiveMap();
  let userNewsDb = loadUserNewsDb();
  let remoteUserNewsDatabases = {};

  function getActorStorageSuffix() {
    return currentUser ? `user_${currentUser.usernameLower}` : guestToken;
  }

  function getCanonicalNewsProfileKey() {
    return currentUser ? currentUser.usernameLower : guestToken;
  }

  function getStarStorageKey() {
    return LOCAL_STARS_PREFIX + getActorStorageSuffix();
  }

  function getLikedNewsStorageKey() {
    return LOCAL_LIKED_NEWS_PREFIX + getActorStorageSuffix();
  }

  function getStarredArchiveStorageKey() {
    return STARRED_ARCHIVE_PREFIX + getActorStorageSuffix();
  }

  function getUserNewsDbStorageKey() {
    return USER_NEWS_DB_PREFIX + getActorStorageSuffix();
  }

  // IndexedDB Phone Storage mirror so Starred Flows survive any cache clear or news refresh
  function syncStarredArchiveToIndexedDB(archiveMapObj) {
    try {
      if (!('indexedDB' in window)) return;
      const req = indexedDB.open('PaperFlowPhoneStorageDB', 1);
      req.onupgradeneeded = (e) => {
        const idb = e.target.result;
        if (!idb.objectStoreNames.contains('starred_flows')) {
          idb.createObjectStore('starred_flows');
        }
      };
      req.onsuccess = (e) => {
        try {
          const idb = e.target.result;
          const tx = idb.transaction('starred_flows', 'readwrite');
          tx.objectStore('starred_flows').put(archiveMapObj, getActorStorageSuffix());
        } catch (innerErr) {}
      };
    } catch (e) {}
  }

  function restoreStarredArchiveFromIndexedDB() {
    try {
      if (!('indexedDB' in window)) return;
      const req = indexedDB.open('PaperFlowPhoneStorageDB', 1);
      req.onupgradeneeded = (e) => {
        const idb = e.target.result;
        if (!idb.objectStoreNames.contains('starred_flows')) {
          idb.createObjectStore('starred_flows');
        }
      };
      req.onsuccess = (e) => {
        try {
          const idb = e.target.result;
          const tx = idb.transaction('starred_flows', 'readonly');
          const getReq = tx.objectStore('starred_flows').get(getActorStorageSuffix());
          getReq.onsuccess = () => {
            const val = getReq.result;
            if (val && typeof val === 'object') {
              let changed = false;
              Object.entries(val).forEach(([k, postObj]) => {
                if (postObj && postObj.id && !starredPostsArchiveMap[k]) {
                  starredPostsArchiveMap[k] = postObj;
                  localStarredSet.add(k);
                  changed = true;
                }
              });
              if (changed) {
                saveLocalStarredSet();
                try {
                  localStorage.setItem(getStarredArchiveStorageKey(), JSON.stringify(starredPostsArchiveMap));
                } catch (err) {}
                renderSidePanelCounts();
                if (activeViewMode === 'starred') renderFeed();
              }
            }
          };
        } catch (innerErr) {}
      };
    } catch (e) {}
  }

  function loadStarredPostsArchiveMap() {
    try {
      const raw = localStorage.getItem(getStarredArchiveStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) {}
    return {};
  }

  function saveStarredPostsArchiveMap() {
    try {
      localStorage.setItem(getStarredArchiveStorageKey(), JSON.stringify(starredPostsArchiveMap));
      syncStarredArchiveToIndexedDB(starredPostsArchiveMap);
    } catch (e) {}
  }

  function archivePostToPhoneStorage(post) {
    if (!post || !post.id) return;
    const snapshot = {
      id: post.id,
      title: post.title || null,
      body: post.body || '',
      hasEmptyBody: Boolean(post.hasEmptyBody),
      tag: post.tag || 'other',
      customCategory: post.customCategory || null,
      topic: post.topic || null,
      topicTags: Array.isArray(post.topicTags) ? post.topicTags : [],
      alias: post.alias || 'Anonymous',
      authorUsername: post.authorUsername || null,
      authorAvatar: post.authorAvatar || '',
      imageUrl: post.imageUrl || null,
      linkUrl: post.linkUrl || null,
      linkTitle: post.linkTitle || null,
      sourceName: post.sourceName || null,
      isAiNews: Boolean(post.isAiNews || post.summarizedByAi || post.docType === 'ai_news'),
      summarizedByAi: Boolean(post.summarizedByAi || post.isAiNews),
      docType: post.docType || (post.isAiNews ? 'ai_news' : 'post'),
      publishedAt: getPostTimestampMs(post) || Date.now(),
      createdAt: post.createdAt || getPostTimestampMs(post) || Date.now(),
      savedInPhoneAt: Date.now()
    };
    starredPostsArchiveMap[post.id] = snapshot;
    saveStarredPostsArchiveMap();
  }

  function removePostFromPhoneStorage(postId) {
    if (!postId) return;
    if (starredPostsArchiveMap[postId]) {
      delete starredPostsArchiveMap[postId];
      saveStarredPostsArchiveMap();
    }
  }

  function loadLocalStarredSet() {
    try {
      const raw = localStorage.getItem(getStarStorageKey());
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr);
      }
    } catch (e) {}
    return new Set();
  }

  function saveLocalStarredSet() {
    try {
      localStorage.setItem(getStarStorageKey(), JSON.stringify(Array.from(localStarredSet)));
    } catch (e) {}
  }

  function loadLocalLikedNewsSet() {
    try {
      const raw = localStorage.getItem(getLikedNewsStorageKey());
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr);
      }
    } catch (e) {}
    return new Set();
  }

  function saveLocalLikedNewsSet() {
    try {
      localStorage.setItem(getLikedNewsStorageKey(), JSON.stringify(Array.from(localLikedNewsSet)));
    } catch (e) {}
  }

  // Ensure any archived starred items in phone storage are present in localStarredSet
  Object.keys(starredPostsArchiveMap || {}).forEach(id => localStarredSet.add(id));
  restoreStarredArchiveFromIndexedDB();

  // ── PER-USER NEWS DATABASE & AI CUSTOMIZATION ───────────────────────────────
  function loadUserNewsDb() {
    try {
      const raw = localStorage.getItem(getUserNewsDbStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            interactions: Array.isArray(parsed.interactions) ? parsed.interactions : [],
            topicWeights: (parsed.topicWeights && typeof parsed.topicWeights === 'object') ? parsed.topicWeights : {},
            aiProfile: parsed.aiProfile || null,
            updatedAt: parsed.updatedAt || 0
          };
        }
      }
    } catch (e) {}
    return { interactions: [], topicWeights: {}, aiProfile: null, updatedAt: 0 };
  }

  function saveUserNewsDb() {
    try {
      localStorage.setItem(getUserNewsDbStorageKey(), JSON.stringify(userNewsDb));
    } catch (e) {}
  }
  const saveUserNewsDbToLocal = saveUserNewsDb;

  const LIVE_WEB_ORIGIN = 'https://paperflow.hs.vc';
  const CLOUD_API_ORIGIN = 'https://ais-pre-eotzocrlczliqnkorx2spj-296724490539.asia-east1.run.app';

  // Hoisted module-wide state & caches so renderAll() / onSnapshot() never hit Temporal Dead Zone (TDZ)
  var siriGlowTimer = null;
  var swRegistration = null;
  var hasInitialSnapshotLoaded = false;
  var TAG_LABELS = {
    all: 'All Flows',
    other: 'General',
    confession: 'Confession',
    story: 'Story',
    opinion: 'Opinion',
    news: 'News',
    question: 'Question',
    updates: '⚡ Updates'
  };
  var shouldAnimateFeedCards = true;
  var screenSwipeCleanupTimer = null;
  var swipeAnimPhase = false;
  var taskbarEdgeBounceTimer = null;
  var bottomNavMetricsCache = null;
  var topPillMetricsCache = null;
  var modalCloseTimers = new Map();
  var feedCardScrollObserver = null;
  var lockedNewsScoresMap = {};
  var analyzeUserDbTimeout = null;
  var syncUserDbFirestoreTimeout = null;
  var activeReplyTargetByPost = {};
  var pairCryptoKeyCache = new Map();
  var NEWS_TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
  var combinedNewsCacheSig = '';
  var combinedNewsCacheList = null;
  var activeNewsSector = 'all_news';
  var NEWS_SECTOR_DEFINITIONS = [];
  var CLIENT_NEWS_TOPIC_BANNERS = [];
  var DEFAULT_CLIENT_NEWS_BANNERS = [];
  var GUARANTEED_SVG_NEWS_BANNER = '';
  var activeNewsRefreshSeq = 0;
  var hasSyncedNewsOnThisVisit = false;
  var cardDomCache = new Map();
  var activeShareSnapshotState = null;
  var lastStatsSig = '';
  var clientVerifiedTopicImageCache = new Map();

  // ── FRAMER MOTION STAGGERED CARD ENTRANCE ENGINE ───────────────────────────
  const fmActiveCardAnims = new WeakMap();
  const fmSeenCardKeysByView = new Map();
  let fmLastStaggerViewKey = '';
  let fmScrollRevealObserver = null;
  let fmPendingScrollBatch = [];
  let fmScrollBatchRaf = 0;

  function prefersReducedMotionClient() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  function clearFramerCardStyles(el) {
    if (!el) return;
    el.classList.remove('fm-stagger-pending', 'fm-stagger-active');
    el.style.opacity = '';
    el.style.transform = '';
    el.style.willChange = '';
  }

  function animateFramerBatch(elements, { staggerStep = 0.055, startDelay = 0.015, yOffset = 22, fromScale = 0.976 } = {}) {
    if (!elements || elements.length === 0) return;
    if (prefersReducedMotionClient() || typeof fmAnimate !== 'function') {
      elements.forEach(clearFramerCardStyles);
      return;
    }

    const targets = elements.filter(el => el && el.isConnected);
    if (targets.length === 0) return;

    targets.forEach(el => {
      const prev = fmActiveCardAnims.get(el);
      if (prev && typeof prev.stop === 'function') {
        try { prev.stop(); } catch (e) {}
      }
      el.classList.remove('fm-stagger-pending');
      el.classList.add('fm-stagger-active');
    });

    try {
      const controls = fmAnimate(
        targets,
        {
          opacity: [0, 1],
          y: [yOffset, 0],
          scale: [fromScale, 1]
        },
        {
          type: 'spring',
          stiffness: 360,
          damping: 30,
          mass: 0.85,
          delay: fmStagger(staggerStep, { startDelay })
        }
      );

      targets.forEach(el => fmActiveCardAnims.set(el, controls));

      const finishCleanup = () => {
        targets.forEach(el => {
          if (fmActiveCardAnims.get(el) === controls) {
            fmActiveCardAnims.delete(el);
            clearFramerCardStyles(el);
          }
        });
      };

      if (controls && controls.finished && typeof controls.finished.then === 'function') {
        controls.finished.then(finishCleanup, finishCleanup);
      } else {
        setTimeout(finishCleanup, Math.ceil((startDelay + targets.length * staggerStep + 0.55) * 1000));
      }
    } catch (err) {
      targets.forEach(clearFramerCardStyles);
    }
  }

  function disconnectFramerScrollObserver() {
    if (fmScrollRevealObserver) {
      try { fmScrollRevealObserver.disconnect(); } catch (e) {}
      fmScrollRevealObserver = null;
    }
    if (fmScrollBatchRaf) {
      cancelAnimationFrame(fmScrollBatchRaf);
      fmScrollBatchRaf = 0;
    }
    fmPendingScrollBatch = [];
  }

  function getFramerCardKey(el, fallbackIdx) {
    if (!el) return String(fallbackIdx);
    return (
      el.getAttribute('data-post-id') ||
      el.getAttribute('data-channel-slug') ||
      el.getAttribute('data-media-id') ||
      el.id ||
      `card_${fallbackIdx}`
    );
  }

  function scheduleFramerCardStagger(container, {
    selector = '.card',
    viewKey = '',
    staggerStep = 0.055,
    startDelay = 0.015,
    yOffset = 22,
    fromScale = 0.976,
    forceAll = false
  } = {}) {
    if (!container) return;
    const allCards = Array.from(container.querySelectorAll(selector));
    if (allCards.length === 0) return;

    const resolvedViewKey = String(viewKey || 'default');
    const isViewChange = forceAll || resolvedViewKey !== fmLastStaggerViewKey;

    if (isViewChange) {
      disconnectFramerScrollObserver();
      fmLastStaggerViewKey = resolvedViewKey;
      fmSeenCardKeysByView.set(resolvedViewKey, new Set());
    }

    let seenSet = fmSeenCardKeysByView.get(resolvedViewKey);
    if (!seenSet) {
      seenSet = new Set();
      fmSeenCardKeysByView.set(resolvedViewKey, seenSet);
    }

    if (prefersReducedMotionClient() || typeof fmAnimate !== 'function') {
      allCards.forEach((el, idx) => {
        seenSet.add(getFramerCardKey(el, idx));
        clearFramerCardStyles(el);
      });
      return;
    }

    const cardsToAnimate = [];
    allCards.forEach((el, idx) => {
      const key = getFramerCardKey(el, idx);
      if (isViewChange || !seenSet.has(key)) {
        cardsToAnimate.push({ el, key });
      } else {
        clearFramerCardStyles(el);
      }
    });

    if (cardsToAnimate.length === 0) return;

    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const immediateBatch = [];
    const deferredBatch = [];

    cardsToAnimate.forEach(({ el, key }) => {
      const rect = el.getBoundingClientRect();
      const isNearViewport = rect.top < vh + 110 && rect.bottom > -60;
      if (isNearViewport && immediateBatch.length < 10) {
        seenSet.add(key);
        immediateBatch.push(el);
      } else if (rect.top <= -60) {
        // Already scrolled past above viewport — keep instantly visible with no flash
        seenSet.add(key);
        clearFramerCardStyles(el);
      } else {
        deferredBatch.push({ el, key });
      }
    });

    if (immediateBatch.length > 0) {
      animateFramerBatch(immediateBatch, { staggerStep, startDelay, yOffset, fromScale });
    }

    if (deferredBatch.length > 0 && typeof IntersectionObserver !== 'undefined') {
      if (!fmScrollRevealObserver) {
        fmScrollRevealObserver = new IntersectionObserver((entries) => {
          entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            const target = entry.target;
            fmScrollRevealObserver.unobserve(target);
            const k = target.dataset.fmRevealKey;
            if (k && seenSet) seenSet.add(k);
            fmPendingScrollBatch.push(target);
          });
          if (fmPendingScrollBatch.length > 0 && !fmScrollBatchRaf) {
            fmScrollBatchRaf = requestAnimationFrame(() => {
              const batch = fmPendingScrollBatch.splice(0, fmPendingScrollBatch.length);
              fmScrollBatchRaf = 0;
              animateFramerBatch(batch, {
                staggerStep: Math.min(staggerStep, 0.045),
                startDelay: 0,
                yOffset: Math.min(yOffset, 18),
                fromScale
              });
            });
          }
        }, { rootMargin: '90px 0px 90px 0px', threshold: 0.01 });
      }

      deferredBatch.forEach(({ el, key }) => {
        el.dataset.fmRevealKey = key;
        el.classList.add('fm-stagger-pending');
        fmScrollRevealObserver.observe(el);
      });
    } else if (deferredBatch.length > 0) {
      deferredBatch.forEach(({ el, key }) => {
        seenSet.add(key);
        clearFramerCardStyles(el);
      });
    }
  }

  window.pfFramerMotion = {
    animate: fmAnimate,
    stagger: fmStagger,
    scheduleCardStagger: scheduleFramerCardStagger
  };
  var assignedCardBannerByPostId = new Map();
  var usedFallbackBannerUrls = new Set();

  // ── INSTAGRAM × REDDIT PUBLIC FOLLOWABLE CHANNELS STATE ─────────────────────
  var publicChannelsList = [];
  var followedChannelsSet = new Set();
  var followedUsersSet = new Set();
  var creatorFollowerCountsMap = {};
  var postVotesMap = {};       // postId -> { score, upvotes, downvotes, userVote }
  var postChannelsMap = {};    // postId -> channelSlug
  var postPollsMap = {};       // postId -> normalized poll payload
  var postGalleriesMap = {};   // postId -> [imageUrl, ...]
  var postLinkPreviewsMap = {}; // postId -> { url, title, description, image, siteName, domain }
  var channelMetaBySlug = {};   // slug -> { mods: [], banned: [], pinnedPostIds: [] }
  var verifiedUsersMap = {};    // usernameLower -> true
  var firestoreChannelsBySlug = {};
  var firestoreVotesByPost = {};
  var firestoreChFollowsBySlug = {};
  var firestoreUserFollowsByTarget = {};
  var firestorePollDefsByPost = {};
  var firestorePollVotesByPost = {};
  var activeBookmarkFolder = 'all';
  var newsCustomizeOpen = false;
  var draftVideoUrl = '';

  const CUSTOMIZABLE_NEWS_CATEGORIES = [
    { key: 'ai', label: 'AI & Models' },
    { key: 'tech', label: 'Tech & Silicon' },
    { key: 'science', label: 'Science' },
    { key: 'games', label: 'Games' },
    { key: 'hollywood', label: 'Hollywood' },
    { key: 'bollywood', label: 'Bollywood' },
    { key: 'marvel', label: 'Marvel' },
    { key: 'facts', label: 'Facts' }
  ];

  function sanitizeFirestoreDocSegment(val, maxLen = 64) {
    return String(val || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, maxLen) || 'anon';
  }

  const PF_ALLOWED_TAGS = new Set(['other', 'confession', 'story', 'opinion', 'news', 'question', 'updates']);

  function sanitizeFirestoreDocId(docId) {
    return String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  }

  function logStructuredFirestoreError(err, operationType, path) {
    const info = {
      error: err instanceof Error ? err.message : String(err),
      operationType,
      path: path || null,
      authInfo: {
        userId: currentUser?.usernameLower || null,
        email: null,
        emailVerified: null,
        isAnonymous: !currentUser,
        tenantId: null,
        providerInfo: []
      }
    };
    console.warn('Firestore Error:', JSON.stringify(info));
  }

  async function safeFirestoreSet(docId, payload) {
    if (!docId || isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) return false;
    const safeId = sanitizeFirestoreDocId(docId);
    if (!safeId) return false;
    const rawBody = (payload && typeof payload.body === 'string' && payload.body.trim())
      ? payload.body.trim()
      : String(payload?.docType || 'sync_record');
    const rawTag = String(payload?.tag || 'other').trim().toLowerCase();
    const rawAlias = String(payload?.alias || currentUser?.username || 'Reader').trim() || 'Reader';
    const docData = {
      ...payload,
      body: rawBody.slice(0, 5000),
      tag: PF_ALLOWED_TAGS.has(rawTag) ? rawTag : 'other',
      alias: rawAlias.slice(0, 30),
      ts: serverTimestamp()
    };
    try {
      await setDoc(doc(db, "posts", safeId), docData);
      return true;
    } catch (e) {
      if (isQuotaError(e)) markFirestoreQuotaExhausted();
      else logStructuredFirestoreError(e, 'write', `posts/${safeId}`);
      return false;
    }
  }

  async function safeFirestoreDelete(docId) {
    if (!docId || isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) return false;
    const safeId = sanitizeFirestoreDocId(docId);
    if (!safeId) return false;
    try {
      await deleteDoc(doc(db, "posts", safeId));
      return true;
    } catch (e) {
      if (isQuotaError(e)) markFirestoreQuotaExhausted();
      else logStructuredFirestoreError(e, 'delete', `posts/${safeId}`);
      return false;
    }
  }

  function loadBookmarkFoldersState() {
    const key = 'pf_bm_folders_v1_' + getSocialActorKeyForChannels();
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || 'null');
      if (parsed && Array.isArray(parsed.folders) && parsed.map && typeof parsed.map === 'object') {
        const cleanFolders = Array.from(new Set(parsed.folders.map(f => String(f || '').trim()).filter(Boolean)));
        if (!cleanFolders.length) cleanFolders.push('Read Later');
        return { folders: cleanFolders, map: parsed.map, updatedAt: Number(parsed.updatedAt) || 0 };
      }
    } catch (e) {}
    return { folders: ['Read Later'], map: {}, updatedAt: 0 };
  }
  var bookmarkFoldersState = loadBookmarkFoldersState();

  function saveBookmarkFoldersState(syncRemote = true) {
    bookmarkFoldersState.updatedAt = Date.now();
    const key = 'pf_bm_folders_v1_' + getSocialActorKeyForChannels();
    try { localStorage.setItem(key, JSON.stringify(bookmarkFoldersState)); } catch (e) {}
    if (syncRemote && currentUser && currentUser.usernameLower) {
      const u = sanitizeFirestoreDocSegment(currentUser.usernameLower, 40);
      safeFirestoreSet(`__bmfolders__${u}`, {
        docType: 'bm_folders',
        usernameLower: currentUser.usernameLower,
        foldersJson: JSON.stringify(bookmarkFoldersState.folders.slice(0, 24)),
        mapJson: JSON.stringify(bookmarkFoldersState.map),
        updatedAt: bookmarkFoldersState.updatedAt
      });
    }
  }

  window.setActiveBookmarkFolder = function (folderName) {
    activeBookmarkFolder = folderName || 'all';
    if (activeViewMode === 'starred') renderFeed();
  };

  window.createBookmarkFolder = function () {
    const input = document.getElementById('newBmFolderInput');
    let name = (input?.value || '').trim();
    if (!name && typeof window.prompt === 'function') {
      name = (window.prompt('New bookmark folder name:') || '').trim();
    }
    name = name.slice(0, 28);
    if (!name || name.toLowerCase() === 'all') return;
    if (!bookmarkFoldersState.folders.some(f => f.toLowerCase() === name.toLowerCase())) {
      bookmarkFoldersState.folders.push(name);
      saveBookmarkFoldersState(true);
    }
    activeBookmarkFolder = name;
    if (input) input.value = '';
    showToast(`Folder "${name}" ready`);
    if (activeViewMode === 'starred') renderFeed();
  };

  window.assignStarredPostToFolder = function (postId, folderName, e) {
    if (e) e.stopPropagation();
    if (!postId) return;
    if (!folderName) {
      delete bookmarkFoldersState.map[postId];
    } else {
      bookmarkFoldersState.map[postId] = String(folderName).trim().slice(0, 28);
    }
    saveBookmarkFoldersState(true);
    showToast(folderName ? `Saved to "${folderName}"` : 'Removed from folder');
    if (activeViewMode === 'starred') renderFeed();
  };

  function loadHiddenNewsCategories() {
    const key = 'pf_hidden_news_cats_v1_' + (typeof currentUser !== 'undefined' && currentUser ? currentUser.usernameLower : 'guest');
    try {
      const arr = JSON.parse(localStorage.getItem(key) || '[]');
      return new Set(Array.isArray(arr) ? arr.map(x => String(x || '').toLowerCase()) : []);
    } catch (e) {
      return new Set();
    }
  }
  var hiddenNewsCategoriesSet = loadHiddenNewsCategories();

  function saveHiddenNewsCategories(syncRemote = true) {
    const uKey = (currentUser && currentUser.usernameLower) ? currentUser.usernameLower : 'guest';
    const arr = Array.from(hiddenNewsCategoriesSet);
    const updatedAt = Date.now();
    try { localStorage.setItem('pf_hidden_news_cats_v1_' + uKey, JSON.stringify(arr)); } catch (e) {}
    if (syncRemote && currentUser && currentUser.usernameLower) {
      safeFirestoreSet(`__newsprefs__${sanitizeFirestoreDocSegment(currentUser.usernameLower, 40)}`, {
        docType: 'news_prefs',
        usernameLower: currentUser.usernameLower,
        hiddenCats: arr,
        updatedAt
      });
    }
  }

  window.toggleNewsCustomizePanel = function () {
    newsCustomizeOpen = !newsCustomizeOpen;
    const feedEl = document.getElementById('feed');
    if (feedEl) feedEl.dataset.feedSignature = '';
    renderFeed();
  };

  window.toggleHiddenNewsCategory = function (catKey) {
    const k = String(catKey || '').trim().toLowerCase();
    if (!k) return;
    if (hiddenNewsCategoriesSet.has(k)) {
      hiddenNewsCategoriesSet.delete(k);
    } else {
      if (hiddenNewsCategoriesSet.size >= CUSTOMIZABLE_NEWS_CATEGORIES.length - 1) {
        showToast('Keep at least one news category visible.');
        return;
      }
      hiddenNewsCategoriesSet.add(k);
    }
    saveHiddenNewsCategories(true);
    const feedEl = document.getElementById('feed');
    if (feedEl) feedEl.dataset.feedSignature = '';
    renderFeed();
  };

  function computeReadingTimeLabel(text) {
    const w = pfWasmCall('reading_time', String(text || ''));
    if (w) return w;
    const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
    const mins = Math.max(1, Math.round(words / 210));
    return `${mins} min read`;
  }

  function getNewsFreshnessMeta() {
    const updatedAt = Number(aiNewsLastUpdated) || 0;
    const w = pfWasmCall('freshness', JSON.stringify({ updatedAt, now: Date.now(), wasFresh: Boolean(aiNewsLastSyncWasFresh) }));
    if (w) {
      try { return JSON.parse(w); } catch (_) {}
    }
    if (!updatedAt) return { isFresh: false, label: 'Cached · waiting for sync' };
    const ageMs = Math.max(0, Date.now() - updatedAt);
    const ageMins = Math.floor(ageMs / 60000);
    const ageText = ageMins < 1 ? 'just now' : (ageMins < 60 ? `${ageMins}m ago` : `${Math.floor(ageMins / 60)}h ago`);
    const isFresh = Boolean(aiNewsLastSyncWasFresh || ageMs < 15 * 60 * 1000);
    return {
      isFresh,
      label: isFresh ? `Fresh · ${ageText}` : `Cached · ${ageText}`
    };
  }

  function isChannelAdmin(ch) {
    if (!currentUser || !currentUser.usernameLower || !ch) return false;
    const me = currentUser.usernameLower;
    if (isDeveloperUser(me)) return true;
    return String(ch.creatorUsername || '').toLowerCase() === me;
  }

  function isChannelMod(ch) {
    if (!currentUser || !currentUser.usernameLower || !ch) return false;
    if (isChannelAdmin(ch)) return true;
    const meta = channelMetaBySlug[ch.slug];
    return Boolean(meta && Array.isArray(meta.mods) && meta.mods.includes(currentUser.usernameLower));
  }

  function isUserBannedInChannel(ch, usernameLower) {
    if (!ch || !usernameLower) return false;
    const clean = String(usernameLower).trim().toLowerCase();
    if (isDeveloperUser(clean)) return false;
    if (String(ch.creatorUsername || '').toLowerCase() === clean) return false;
    const meta = channelMetaBySlug[ch.slug];
    return Boolean(meta && Array.isArray(meta.banned) && meta.banned.includes(clean));
  }

  function persistChannelMeta(slug) {
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!cleanSlug) return;
    const meta = channelMetaBySlug[cleanSlug] || { mods: [], banned: [], pinnedPostIds: [] };
    channelMetaBySlug[cleanSlug] = meta;
    safeFirestoreSet(`__chmeta__${sanitizeFirestoreDocSegment(cleanSlug, 48)}`, {
      docType: 'channel_meta',
      slug: cleanSlug,
      mods: Array.from(new Set(meta.mods || [])).slice(0, 30),
      banned: Array.from(new Set(meta.banned || [])).slice(0, 100),
      pinnedPostIds: Array.from(new Set(meta.pinnedPostIds || [])).slice(0, 12),
      updatedAt: Date.now()
    });
  }

  window.toggleChannelPinPost = function (slug, postId, e) {
    if (e) e.stopPropagation();
    const ch = getChannelBySlug(slug);
    if (!ch || !isChannelMod(ch)) {
      showToast('Only channel moderators can pin posts.');
      return;
    }
    const meta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
    const pins = Array.isArray(meta.pinnedPostIds) ? [...meta.pinnedPostIds] : [];
    const idx = pins.indexOf(postId);
    if (idx >= 0) {
      pins.splice(idx, 1);
      showToast(`Unpinned from c/${ch.slug}`);
    } else {
      pins.unshift(postId);
      showToast(`Pinned in c/${ch.slug}`);
    }
    meta.pinnedPostIds = pins.slice(0, 10);
    channelMetaBySlug[ch.slug] = meta;
    persistChannelMeta(ch.slug);
    cardDomCache.delete(postId);
    renderFeed();
  };

  window.addChannelModFromInput = function (slug) {
    const ch = getChannelBySlug(slug);
    if (!ch || !isChannelAdmin(ch)) return;
    const inp = document.getElementById(`chModInput-${ch.slug}`);
    const target = String(inp?.value || '').trim().toLowerCase().replace(/^@/, '');
    if (!target || target.length < 2) { showToast('Enter a valid username.'); return; }
    const meta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
    if (!meta.mods.includes(target)) meta.mods.push(target);
    meta.banned = (meta.banned || []).filter(u => u !== target);
    channelMetaBySlug[ch.slug] = meta;
    if (inp) inp.value = '';
    persistChannelMeta(ch.slug);
    showToast(`Added @${target} as moderator`);
    renderFeed();
  };

  window.removeChannelMod = function (slug, usernameRaw) {
    const ch = getChannelBySlug(slug);
    if (!ch || !isChannelAdmin(ch)) return;
    const target = String(usernameRaw || '').trim().toLowerCase().replace(/^@/, '');
    const meta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
    meta.mods = (meta.mods || []).filter(u => u !== target);
    channelMetaBySlug[ch.slug] = meta;
    persistChannelMeta(ch.slug);
    showToast(`Removed @${target} as moderator`);
    renderFeed();
  };

  window.banUserFromChannelInput = function (slug) {
    const ch = getChannelBySlug(slug);
    if (!ch || !isChannelMod(ch)) return;
    const inp = document.getElementById(`chBanInput-${ch.slug}`);
    const target = String(inp?.value || '').trim().toLowerCase().replace(/^@/, '');
    if (!target || target.length < 2) { showToast('Enter a valid username.'); return; }
    if (isDeveloperUser(target) || target === String(ch.creatorUsername || '').toLowerCase()) {
      showToast('Cannot ban the developer or channel creator.');
      return;
    }
    const meta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
    if (!meta.banned.includes(target)) meta.banned.push(target);
    meta.mods = (meta.mods || []).filter(u => u !== target);
    channelMetaBySlug[ch.slug] = meta;
    if (inp) inp.value = '';
    persistChannelMeta(ch.slug);
    showToast(`Banned @${target} from c/${ch.slug}`);
    renderFeed();
  };

  window.unbanUserFromChannel = function (slug, usernameRaw) {
    const ch = getChannelBySlug(slug);
    if (!ch || !isChannelMod(ch)) return;
    const target = String(usernameRaw || '').trim().toLowerCase().replace(/^@/, '');
    const meta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
    meta.banned = (meta.banned || []).filter(u => u !== target);
    channelMetaBySlug[ch.slug] = meta;
    persistChannelMeta(ch.slug);
    showToast(`Unbanned @${target} in c/${ch.slug}`);
    renderFeed();
  };

  window.toggleVerifyUser = async function (usernameRaw, displayName) {
    if (!currentUser || !isDeveloperUser(currentUser.usernameLower)) {
      showToast('Only @Marvelist can verify accounts.');
      return;
    }
    const target = String(usernameRaw || '').trim().toLowerCase().replace(/^@/, '');
    if (!target) return;
    const nextVal = !verifiedUsersMap[target];
    verifiedUsersMap[target] = nextVal;
    const docId = `__badge__${sanitizeFirestoreDocSegment(target, 48)}`;
    if (nextVal) {
      await safeFirestoreSet(docId, { docType: 'user_badge', usernameLower: target, verified: true, updatedBy: currentUser.usernameLower, updatedAt: Date.now() });
      showToast(`Verified @${target}`);
    } else {
      await safeFirestoreDelete(docId);
      showToast(`Removed verification for @${target}`);
    }
    cardDomCache.clear();
    renderFeed();
    if (typeof window.openUserProfileModal === 'function') {
      window.openUserProfileModal(displayName || target, target, null);
    }
  };

  function computeUserKarmaAndStats(uLowerRaw) {
    const uLower = String(uLowerRaw || '').trim().toLowerCase().replace(/^@/, '');
    if (!uLower) return { flows: 0, replies: 0, karma: 0, isModAnywhere: false, hasChannel: false };
    let flows = 0;
    let scoreSum = 0;
    let replies = 0;
    (allPosts || []).forEach(p => {
      if (!p || p.isAiNews || p.docType === 'ai_news') return;
      const author = String(p.authorUsername || p.alias || '').trim().toLowerCase();
      if (author === uLower) {
        flows += 1;
        const likesLen = getPostLikesList(p).length;
        const rawVote = Number((postVotesMap[p.id] && postVotesMap[p.id].score) || 0);
        scoreSum += likesLen + rawVote;
      }
    });
    Object.values(commentsByPost || {}).forEach(list => {
      (list || []).forEach(c => {
        const cAuthor = String(c.authorUsername || c.author || '').trim().toLowerCase();
        if (cAuthor === uLower) replies += 1;
      });
    });
    const isModAnywhere = Object.values(channelMetaBySlug || {}).some(m => Array.isArray(m?.mods) && m.mods.includes(uLower));
    const hasChannel = (publicChannelsList || []).some(ch => String(ch?.creatorUsername || '').toLowerCase() === uLower);
    const followers = Number(creatorFollowerCountsMap[uLower] || 0);
    const wk = pfWasmCall('karma', JSON.stringify({ flows, replies, scoreSum, followers }));
    const karma = wk !== null ? Number(wk) : Math.max(0, (flows * 5) + (replies * 2) + (scoreSum * 3) + (followers * 2));
    return { flows, replies, karma, isModAnywhere, hasChannel };
  }

  function getUserBadges(uLowerRaw) {
    const uLower = String(uLowerRaw || '').trim().toLowerCase().replace(/^@/, '');
    if (!uLower) return [];
    const stats = computeUserKarmaAndStats(uLower);
    const w = pfWasmCall('badges', JSON.stringify({
      isDev: isDeveloperUser(uLower),
      isVerified: Boolean(verifiedUsersMap[uLower]),
      isModAnywhere: stats.isModAnywhere,
      hasChannel: stats.hasChannel,
      flows: stats.flows,
      karma: stats.karma
    }));
    if (w) {
      try { return JSON.parse(w); } catch (_) {}
    }
    const badges = [];
    if (isDeveloperUser(uLower)) badges.push({ label: 'Dev', cls: 'pf-badge-verified', icon: '⚡' });
    if (verifiedUsersMap[uLower]) badges.push({ label: 'Verified', cls: 'pf-badge-verified', icon: '✓' });
    if (stats.isModAnywhere) badges.push({ label: 'Mod', cls: 'pf-badge-mod', icon: '🛡' });
    if (stats.hasChannel) badges.push({ label: 'Creator', cls: 'pf-badge-creator', icon: '✦' });
    if (stats.karma >= 120) badges.push({ label: 'Top Voice', cls: 'pf-badge-top', icon: '▲' });
    else if (stats.karma >= 35 || stats.flows >= 3) badges.push({ label: 'OG', cls: 'pf-badge-og', icon: '◆' });
    return badges;
  }

  function renderUserBadgesHTML(uLowerRaw, compact = false) {
    const uLower = String(uLowerRaw || '').trim().toLowerCase().replace(/^@/, '');
    if (!uLower) return '';
    if (_pfWasm) {
      const stats = computeUserKarmaAndStats(uLower);
      const w = pfWasmCall('badges_html', JSON.stringify({
        isDev: isDeveloperUser(uLower),
        isVerified: Boolean(verifiedUsersMap[uLower]),
        isModAnywhere: stats.isModAnywhere,
        hasChannel: stats.hasChannel,
        flows: stats.flows,
        karma: stats.karma,
        compact: Boolean(compact)
      }));
      if (w !== null) return w;
    }
    const badges = getUserBadges(uLowerRaw);
    if (!badges.length) return '';
    const slice = compact ? badges.slice(0, 2) : badges;
    return slice.map(b => `<span class="pf-badge-chip ${b.cls}">${b.icon} ${esc(b.label)}</span>`).join('');
  }

  function recomputeMergedPostVote(postId) {
    const voteObj = firestoreVotesByPost[postId] || {};
    const actorKey = getSocialActorKeyForChannels();
    let up = 0;
    let down = 0;
    let userVote = 0;
    Object.entries(voteObj).forEach(([ak, dir]) => {
      const d = Number(dir) || 0;
      if (d === 1) up++;
      else if (d === -1) down++;
      if (ak === actorKey) userVote = d;
    });
    postVotesMap[postId] = { score: up - down, upvotes: up, downvotes: down, userVote };
  }

  function recomputeMergedPoll(postId) {
    const def = firestorePollDefsByPost[postId];
    if (!def || !Array.isArray(def.options) || def.options.length < 2) return;
    const votes = firestorePollVotesByPost[postId] || {};
    const actorKey = getSocialActorKeyForChannels();
    const counts = {};
    let totalVotes = 0;
    let userVoteOptionId = null;
    Object.entries(votes).forEach(([ak, optId]) => {
      counts[optId] = (counts[optId] || 0) + 1;
      totalVotes += 1;
      if (ak === actorKey) userVoteOptionId = optId;
    });
    postPollsMap[postId] = {
      question: def.question || '',
      expiresAt: def.expiresAt || null,
      totalVotes,
      userVoteOptionId,
      options: def.options.map(o => {
        const c = counts[o.id] || 0;
        return {
          id: o.id,
          text: o.text,
          count: c,
          pct: totalVotes > 0 ? Math.round((c / totalVotes) * 100) : 0
        };
      })
    };
  }
  var activityItemsList = [];
  var activityUnreadCount = 0;
  var activeActivityTab = 'all'; // 'all' | 'replies' | 'mentions' | 'follows'
  var channelDirectorySort = 'trending'; // 'trending' | 'popular' | 'new'
  var channelDirectoryCategory = 'all'; // 'all' | 'gaming' | 'cinema' | 'ai' | 'science' | 'community'
  var collapsedCommentIdsSet = new Set();
  var draftGalleryImages = [];
  var draftLinkPreview = null;
  var activeBoardScope = 'all'; // 'all' | 'following'
  var activeBoardSort = 'hot';  // 'hot' | 'new' | 'top'
  var activeChannelSlug = null;
  var activeChannelTab = 'posts'; // 'posts' | 'media' | 'about'
  var channelDirectorySearch = '';
  var newChannelDraftIcon = '✦';
  var newChannelDraftAccent = '#c84b2f';

  function getSocialActorKeyForChannels() {
    return currentUser ? `user_${currentUser.usernameLower}` : guestToken;
  }

  function loadLocalChannelsState() {
    try {
      const cachedCh = JSON.parse(localStorage.getItem('pf_public_channels_cache_v1') || '[]');
      if (Array.isArray(cachedCh) && cachedCh.length > 0) publicChannelsList = cachedCh;
    } catch (e) {}
    try {
      const fCh = JSON.parse(localStorage.getItem('pf_followed_channels_v1_' + getSocialActorKeyForChannels()) || '[]');
      followedChannelsSet = new Set(Array.isArray(fCh) ? fCh : []);
    } catch (e) { followedChannelsSet = new Set(); }
    try {
      const fUs = JSON.parse(localStorage.getItem('pf_followed_users_v1_' + getSocialActorKeyForChannels()) || '[]');
      followedUsersSet = new Set(Array.isArray(fUs) ? fUs : []);
    } catch (e) { followedUsersSet = new Set(); }
    try {
      const vMap = JSON.parse(localStorage.getItem('pf_post_votes_v1_' + getSocialActorKeyForChannels()) || '{}');
      postVotesMap = (vMap && typeof vMap === 'object') ? vMap : {};
    } catch (e) { postVotesMap = {}; }
  }

  let _saveChannelsTimer = null;
  function _flushLocalChannelsState() {
    if (_saveChannelsTimer) { clearTimeout(_saveChannelsTimer); _saveChannelsTimer = null; }
    const key = getSocialActorKeyForChannels();
    try {
      localStorage.setItem('pf_public_channels_cache_v1', JSON.stringify(publicChannelsList.slice(0, 60)));
      localStorage.setItem('pf_followed_channels_v1_' + key, JSON.stringify(Array.from(followedChannelsSet)));
      localStorage.setItem('pf_followed_users_v1_' + key, JSON.stringify(Array.from(followedUsersSet)));
      localStorage.setItem('pf_post_votes_v1_' + key, JSON.stringify(postVotesMap));
    } catch (e) {}
  }
  function saveLocalChannelsState() {
    if (_saveChannelsTimer) clearTimeout(_saveChannelsTimer);
    _saveChannelsTimer = setTimeout(_flushLocalChannelsState, 180);
  }
  window.addEventListener('pagehide', _flushLocalChannelsState);
  loadLocalChannelsState();

  function getChannelBySlug(slug) {
    if (!slug) return null;
    const clean = String(slug).trim().toLowerCase().replace(/^c\//, '');
    return (publicChannelsList || []).find(c => c && c.slug === clean) || null;
  }

  function resolvePostChannelSlug(post) {
    if (!post) return '';
    if (getRigidNewsCategoryKey(post) === 'hotties') return '';
    const explicit = String(post.channelSlug || (post.id && postChannelsMap[post.id]) || '').trim().toLowerCase();
    if (explicit && getChannelBySlug(explicit)) return explicit;
    if (post.isAiNews || post.docType === 'ai_news' || post.tag === 'news') {
      const sec = getRigidNewsCategoryKey(post);
      if (sec === 'games') return 'gaming';
      if (sec === 'hollywood' || sec === 'bollywood' || sec === 'marvel') return 'cinema';
      if (sec === 'ai' || sec === 'tech') return 'ai-builders';
      if (sec === 'science' || sec === 'facts') return 'science-facts';
      return '';
    }
    const cat = getEffectivePostCategory(post);
    if (cat === 'updates') return 'paperflow-official';
    if (cat === 'confession') return 'confessions';
    return explicit || '';
  }

  function getPostVoteState(post) {
    if (!post || !post.id) return { score: 0, userVote: 0 };
    const voteRec = postVotesMap[post.id] || { score: 0, userVote: 0 };
    const likeCount = getPostLikesList(post).length;
    return {
      score: (Number(voteRec.score) || 0) + likeCount,
      rawVoteScore: Number(voteRec.score) || 0,
      userVote: Number(voteRec.userVote) || 0
    };
  }

  function computeRedditHotScore(post) {
    const v = getPostVoteState(post).score;
    const commentsCount = getPostCommentsList(post).length;
    const now = Date.now();
    const pubMs = getPostTimestampMs(post) || now;
    const w = pfWasmCall('hot_score', JSON.stringify({ score: v, comments: commentsCount, ts: pubMs, now }));
    if (w !== null) {
      const parsed = Number(w);
      if (Number.isFinite(parsed)) return parsed;
    }
    const ageHours = Math.max(0.25, (now - pubMs) / (1000 * 60 * 60));
    return ((v + 1) + commentsCount * 1.6) / Math.pow(ageHours + 2, 1.32);
  }

  function getPostsForPublicChannel(slug) {
    const ch = getChannelBySlug(slug);
    if (!ch) return [];
    const seen = new Set();
    const collected = [];
    const addIfMatch = (p) => {
      if (!p || !p.id || seen.has(p.id) || deletedPostIdsSet.has(p.id)) return;
      if (getRigidNewsCategoryKey(p) === 'hotties') return;
      const resolved = resolvePostChannelSlug(p);
      const sectorKey = getRigidNewsCategoryKey(p);
      const linkedSectors = Array.isArray(ch.linkedNewsSectors) ? ch.linkedNewsSectors : [];
      if (resolved === ch.slug || (linkedSectors.length > 0 && linkedSectors.includes(sectorKey) && (p.isAiNews || p.docType === 'ai_news'))) {
        seen.add(p.id);
        collected.push(p);
      }
    };
    (allPosts || []).forEach(addIfMatch);
    if (Array.isArray(ch.linkedNewsSectors) && ch.linkedNewsSectors.length > 0) {
      getCombinedNewsColumnPosts().forEach(addIfMatch);
    }
    return collected;
  }

  function renderChannelSelectOptions(preselectSlug = null) {
    const sel = document.getElementById('postChannel');
    if (!sel) return;
    const targetVal = preselectSlug !== null ? preselectSlug : sel.value;
    let html = `<option value="">General Board (All Flows)</option>`;
    (publicChannelsList || []).forEach(ch => {
      html += `<option value="${esc(ch.slug)}">${esc(ch.icon || '✦')} c/${esc(ch.slug)} — ${esc(ch.name)}</option>`;
    });
    sel.innerHTML = html;
    if (targetVal && getChannelBySlug(targetVal)) {
      sel.value = targetVal;
    } else {
      sel.value = '';
    }
  }

  window.fetchAndSyncPublicChannels = async function () {
    try {
      const actor = encodeURIComponent(getSocialActorKeyForChannels());
      const res = await fetch(`${getApiBaseOrigin()}/api/channels?user=${actor}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      if (Array.isArray(data.channels)) {
        publicChannelsList = data.channels;
        followedChannelsSet = new Set(data.channels.filter(c => c.isFollowing).map(c => c.slug));
      }
      if (Array.isArray(data.followedUsers)) {
        followedUsersSet = new Set(data.followedUsers);
      }
      if (data.creatorFollowerCounts && typeof data.creatorFollowerCounts === 'object') {
        creatorFollowerCountsMap = data.creatorFollowerCounts;
      }
      if (data.postVotes && typeof data.postVotes === 'object') {
        postVotesMap = { ...postVotesMap, ...data.postVotes };
      }
      if (data.postChannels && typeof data.postChannels === 'object') {
        postChannelsMap = { ...postChannelsMap, ...data.postChannels };
      }
      if (data.postPolls && typeof data.postPolls === 'object') {
        postPollsMap = { ...postPollsMap, ...data.postPolls };
      }
      if (data.postGalleries && typeof data.postGalleries === 'object') {
        postGalleriesMap = { ...postGalleriesMap, ...data.postGalleries };
      }
      if (data.postLinkPreviews && typeof data.postLinkPreviews === 'object') {
        postLinkPreviewsMap = { ...postLinkPreviewsMap, ...data.postLinkPreviews };
      }
      if (Array.isArray(data.channelPosts) && data.channelPosts.length > 0) {
        const existingIds = new Set(allPosts.map(p => p.id));
        let addedAny = false;
        data.channelPosts.forEach(cp => {
          if (cp && cp.id && !existingIds.has(cp.id) && !deletedPostIdsSet.has(cp.id)) {
            allPosts.push(cp);
            existingIds.add(cp.id);
            addedAny = true;
          }
        });
        if (addedAny) {
          allPosts.sort((a, b) => getPostTimestampMs(b) - getPostTimestampMs(a));
        }
      }
      saveLocalChannelsState();
      renderChannelSelectOptions();
      if (currentUser && currentUser.usernameLower) {
        window.fetchActivityInbox();
      } else {
        activityItemsList = [];
        activityUnreadCount = 0;
      }
      renderAll();
    } catch (e) {}
  };

  // ── v1.0.7 SOCIAL HELPERS: @MENTIONS, ACTIVITY INBOX, POLLS, CAROUSELS ────
  function extractMentionUsernames(text) {
    const out = new Set();
    const re = /(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_]{2,24})/g;
    let m;
    const str = String(text || '');
    while ((m = re.exec(str)) !== null) {
      out.add(m[1].toLowerCase());
    }
    return Array.from(out).slice(0, 8);
  }

  function formatRichTextWithMentions(rawText) {
    const str = String(rawText || '');
    const w = pfWasmCall('rich_markdown', str);
    if (w !== null) return w;
    const escaped = esc(str);
    return escaped
      .replace(/(^|[^a-zA-Z0-9_])@([a-zA-Z0-9_]{2,24})/g, (match, prefix, uname) => {
        const safeUser = esc(uname);
        const safeLower = esc(uname.toLowerCase());
        return `${prefix}<span class="pf-mention-link" role="button" tabindex="0" onclick="event.stopPropagation(); openUserProfileModal('${safeUser}', '${safeLower}', event)">@${safeUser}</span>`;
      })
      .replace(/(^|[^a-zA-Z0-9_&])#([a-zA-Z][a-zA-Z0-9_]{1,31})/g, (match, prefix, tag) => {
        const safeTag = esc(tag);
        const safeLower = esc(tag.toLowerCase());
        return `${prefix}<button type="button" class="pf-hashtag-link" onclick="event.stopPropagation(); filterByHashtag('${safeLower}', event)">#${safeTag}</button>`;
      });
  }

  window.filterByHashtag = function (tag, e) {
    if (e) e.stopPropagation();
    const clean = String(tag || '').trim().toLowerCase().replace(/^#/, '');
    if (!clean) return;
    if (activeViewMode !== 'board') {
      switchViewMode('board', 'all');
    }
    const bubble = document.getElementById('floatingSearchBubble');
    const inp = document.getElementById('searchInput');
    if (bubble) bubble.classList.add('open');
    if (inp) {
      inp.value = `#${clean}`;
      handleSearchInput();
    }
    showToast(`Filtering posts by #${clean}`);
  };

  // ── v1.1.0: COMPACT VS COMFORTABLE FEED DENSITY ────────────────────────────
  function applyFeedDensity(mode) {
    const isCompact = mode === 'compact';
    document.body.classList.toggle('pf-density-compact', isCompact);
    const pill = document.getElementById('densityStatusPill');
    if (pill) {
      pill.textContent = isCompact ? 'ON' : 'OFF';
      pill.classList.toggle('on', isCompact);
    }
    const btn = document.getElementById('feedDensityBtn');
    if (btn) {
      btn.classList.toggle('active', isCompact);
      btn.title = isCompact ? 'Switch to comfortable feed' : 'Switch to compact feed';
    }
  }
  try {
    applyFeedDensity(localStorage.getItem(FEED_DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable');
  } catch (_) {}

  window.toggleFeedDensity = function () {
    const next = document.body.classList.contains('pf-density-compact') ? 'comfortable' : 'compact';
    try { localStorage.setItem(FEED_DENSITY_KEY, next); } catch (_) {}
    applyFeedDensity(next);
    showToast(next === 'compact' ? 'Compact feed enabled' : 'Comfortable feed enabled');
  };

  // ── v1.1.0: EXPORT PERSONAL BACKUP (JSON DOWNLOAD) ─────────────────────────
  window.exportMyPaperFlowBackup = function () {
    const me = currentUser?.usernameLower || '';
    const myPosts = me
      ? (allPosts || []).filter(p => (p.authorUsername || '').toLowerCase() === me || (p.alias || '').trim().toLowerCase() === me)
      : [];
    const starredIds = Array.from(localStarredSet || []);
    const bookmarks = starredIds.map(id => findPostAnywhere(id) || (starredPostsArchiveMap && starredPostsArchiveMap[id]) || { id }).filter(Boolean);
    const payload = {
      app: 'Paper Flow',
      version: '1.1.0',
      exportedAt: new Date().toISOString(),
      profile: currentUser ? {
        username: currentUser.username,
        usernameLower: currentUser.usernameLower,
        bio: currentUser.bio || '',
        avatar: currentUser.avatar || '',
        stats: computeUserKarmaAndStats(currentUser.usernameLower)
      } : null,
      feedDensity: document.body.classList.contains('pf-density-compact') ? 'compact' : 'comfortable',
      followedChannels: Array.from(followedChannelsSet || []),
      followedCreators: Array.from(followedUsersSet || []),
      pinnedChats: Array.from(pmPinnedPeersSet || []),
      hiddenNewsCategories: Array.from(hiddenNewsCategoriesSet || []),
      bookmarkFolders: bookmarkFoldersState || { folders: ['Read Later'], map: {} },
      myPosts,
      bookmarks
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStamp = new Date().toISOString().slice(0, 10);
    const slug = (me || 'reader').replace(/[^a-z0-9_-]/gi, '');
    a.href = url;
    a.download = `paperflow-backup-${slug}-${dateStamp}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (_) {}
    }, 3000);
    showToast(`Exported backup (${myPosts.length} flows, ${bookmarks.length} bookmarks)`);
  };

  // ── v1.1.0: AUTO-SAVED POST DRAFTS ─────────────────────────────────────────
  function readSavedPostDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(POST_DRAFT_KEY) || 'null');
      if (d && typeof d === 'object' && (d.title || d.body || d.linkUrl)) return d;
    } catch (_) {}
    return null;
  }

  function saveComposeDraftNow() {
    if (editingPostId) return;
    const title = document.getElementById('postTitle')?.value || '';
    const body = document.getElementById('postBody')?.value || '';
    const tag = document.getElementById('postTag')?.value || 'other';
    const channel = document.getElementById('postChannel')?.value || '';
    const linkUrl = document.getElementById('postLinkUrl')?.value || '';
    const linkTitle = document.getElementById('postLinkTitle')?.value || '';
    if (!title.trim() && !body.trim() && !linkUrl.trim()) {
      try { localStorage.removeItem(POST_DRAFT_KEY); } catch (_) {}
      return;
    }
    try {
      localStorage.setItem(POST_DRAFT_KEY, JSON.stringify({
        title, body, tag, channel, linkUrl, linkTitle, updatedAt: Date.now()
      }));
    } catch (_) {}
  }

  function scheduleComposeDraftSave() {
    if (editingPostId) return;
    if (_draftSaveTimer) clearTimeout(_draftSaveTimer);
    _draftSaveTimer = setTimeout(saveComposeDraftNow, 300);
  }

  function restoreComposeDraftIfPresent() {
    const banner = document.getElementById('composeDraftBanner');
    const draft = readSavedPostDraft();
    if (!draft) {
      if (banner) banner.style.display = 'none';
      return;
    }
    const titleEl = document.getElementById('postTitle');
    const bodyEl = document.getElementById('postBody');
    const tagEl = document.getElementById('postTag');
    const chEl = document.getElementById('postChannel');
    const linkUrlEl = document.getElementById('postLinkUrl');
    const linkTitleEl = document.getElementById('postLinkTitle');
    if (titleEl && !titleEl.value && draft.title) titleEl.value = draft.title;
    if (bodyEl && !bodyEl.value && draft.body) bodyEl.value = draft.body;
    if (tagEl && draft.tag) tagEl.value = draft.tag;
    if (chEl && draft.channel) chEl.value = draft.channel;
    if (linkUrlEl && !linkUrlEl.value && draft.linkUrl) linkUrlEl.value = draft.linkUrl;
    if (linkTitleEl && !linkTitleEl.value && draft.linkTitle) linkTitleEl.value = draft.linkTitle;
    if (banner) {
      const textEl = document.getElementById('composeDraftText');
      if (textEl) textEl.textContent = `📝 Draft restored (${draft.updatedAt ? formatTime(new Date(draft.updatedAt)) : 'saved'})`;
      banner.style.display = 'flex';
    }
  }

  window.clearComposeDraft = function () {
    try { localStorage.removeItem(POST_DRAFT_KEY); } catch (_) {}
    const t = document.getElementById('postTitle');
    const b = document.getElementById('postBody');
    const lu = document.getElementById('postLinkUrl');
    const lt = document.getElementById('postLinkTitle');
    if (t) t.value = '';
    if (b) b.value = '';
    if (lu) lu.value = '';
    if (lt) lt.value = '';
    const banner = document.getElementById('composeDraftBanner');
    if (banner) banner.style.display = 'none';
    showToast('Draft discarded');
  };

  ['postTitle', 'postBody', 'postTag', 'postChannel', 'postLinkUrl', 'postLinkTitle'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', scheduleComposeDraftSave);
      el.addEventListener('change', scheduleComposeDraftSave);
    }
  });

  function emitSocialActivity(payload) {
    if (!currentUser || !currentUser.usernameLower || !payload || !payload.targetUser) return;
    const targetLower = String(payload.targetUser).trim().toLowerCase().replace(/^@/, '');
    if (!targetLower || targetLower === currentUser.usernameLower) return;
    fetch(`${getApiBaseOrigin()}/api/activity/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: payload.type || 'mention',
        targetUser: targetLower,
        actor: currentUser.username,
        actorUsername: currentUser.usernameLower,
        channelSlug: payload.channelSlug || '',
        postId: payload.postId || '',
        text: String(payload.text || '').slice(0, 180)
      })
    }).catch(() => {});
  }

  function emitMentionActivities(text, postId, channelSlug = '') {
    if (!currentUser || !currentUser.usernameLower) return;
    const mentions = extractMentionUsernames(text);
    mentions.forEach(targetLower => {
      if (targetLower !== currentUser.usernameLower) {
        emitSocialActivity({
          type: 'mention',
          targetUser: targetLower,
          postId: postId || '',
          channelSlug: channelSlug || '',
          text: String(text || '').slice(0, 180)
        });
      }
    });
  }

  window.fetchActivityInbox = async function () {
    if (!currentUser || !currentUser.usernameLower) {
      activityItemsList = [];
      activityUnreadCount = 0;
      renderSidePanelCounts();
      return;
    }
    try {
      const u = encodeURIComponent(currentUser.usernameLower);
      const res = await fetch(`${getApiBaseOrigin()}/api/activity?user=${u}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      activityItemsList = Array.isArray(data.items) ? data.items : [];
      activityUnreadCount = Number(data.unreadCount) || activityItemsList.filter(a => a && !a.read).length;
      renderSidePanelCounts();
      if (activeViewMode === 'replies') renderFeed();
    } catch (e) {}
  };

  window.markAllActivityRead = async function () {
    if (!currentUser || !currentUser.usernameLower) return;
    activityItemsList.forEach(a => { if (a) a.read = true; });
    activityUnreadCount = 0;
    try {
      if (typeof getRepliesToMyPosts === 'function') {
        getRepliesToMyPosts().forEach(({ comment }) => {
          const cid = comment?.docId || comment?.id;
          if (cid && typeof seenReplyIdsSet !== 'undefined') seenReplyIdsSet.add(cid);
        });
        if (typeof saveSeenReplyIdsSet === 'function') saveSeenReplyIdsSet();
      }
    } catch (e) {}
    renderSidePanelCounts();
    if (activeViewMode === 'replies') renderFeed();
    showToast('All activity marked as read.');
    try {
      await fetch(`${getApiBaseOrigin()}/api/activity/mark-read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: currentUser.usernameLower })
      });
    } catch (e) {}
  };

  window.setActivityTab = function (tab) {
    if (!['all', 'replies', 'mentions', 'follows'].includes(tab)) return;
    activeActivityTab = tab;
    if (activeViewMode === 'replies') renderFeed();
  };

  window.toggleCollapseCommentThread = function (commentId, postId, e) {
    if (e) e.stopPropagation();
    if (!commentId) return;
    if (collapsedCommentIdsSet.has(commentId)) {
      collapsedCommentIdsSet.delete(commentId);
    } else {
      collapsedCommentIdsSet.add(commentId);
    }
    const post = findPostAnywhere(postId);
    if (post) updateCardInteractionsInPlace(post);
  };

  window.voteOnPostPoll = async function (postId, optionId, e) {
    if (e) e.stopPropagation();
    if (!postId || !optionId) return;
    const poll = postPollsMap[postId];
    if (!poll) return;
    if (poll.expiresAt && Date.now() > Number(poll.expiresAt)) {
      showToast('This poll has closed.');
      return;
    }
    const actorKey = getSocialActorKeyForChannels();
    // Optimistic local tally + Firestore cross-device sync
    if (!firestorePollVotesByPost[postId]) firestorePollVotesByPost[postId] = {};
    firestorePollVotesByPost[postId][actorKey] = optionId;
    if (firestorePollDefsByPost[postId]) {
      recomputeMergedPoll(postId);
    } else {
      const prevOpt = poll.userVoteOptionId || null;
      let total = 0;
      const nextOpts = (poll.options || []).map(o => {
        let count = Number(o.count) || 0;
        if (o.id === prevOpt && prevOpt !== optionId) count = Math.max(0, count - 1);
        if (o.id === optionId && prevOpt !== optionId) count += 1;
        total += count;
        return { ...o, count };
      }).map(o => ({ ...o, pct: total > 0 ? Math.round((o.count / total) * 100) : 0 }));
      postPollsMap[postId] = { ...poll, userVoteOptionId: optionId, totalVotes: total, options: nextOpts };
    }
    const localPost = findPostAnywhere(postId);
    if (localPost) updateCardInteractionsInPlace(localPost);
    else renderFeed();

    safeFirestoreSet(`__pollvote__${sanitizeFirestoreDocSegment(postId, 42)}__${sanitizeFirestoreDocSegment(actorKey, 36)}`, {
      docType: 'poll_vote',
      postId,
      actorKey,
      optionId,
      updatedAt: Date.now()
    });

    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/posts/${encodeURIComponent(postId)}/poll-vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ optionId, actorKey })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok && data.poll && !firestorePollDefsByPost[postId]) {
          postPollsMap[postId] = data.poll;
          const post = findPostAnywhere(postId);
          if (post) updateCardInteractionsInPlace(post);
        }
      }
    } catch (err) {}
  };

  window.slideCardCarousel = function (postId, dir, e) {
    if (e) e.stopPropagation();
    const track = document.getElementById(`carousel-track-${postId}`);
    if (!track) return;
    const w = track.clientWidth || 1;
    const total = track.children.length || 1;
    const curr = Math.round(track.scrollLeft / w);
    const next = Math.max(0, Math.min(total - 1, curr + dir));
    track.scrollTo({ left: next * w, behavior: 'smooth' });
  };

  window.updateCarouselIndicators = function (trackEl, postId) {
    if (!trackEl) return;
    const w = trackEl.clientWidth || 1;
    const total = trackEl.children.length || 1;
    const idx = Math.max(0, Math.min(total - 1, Math.round(trackEl.scrollLeft / w)));
    const counter = document.getElementById(`carousel-counter-${postId}`);
    if (counter) counter.textContent = `${idx + 1}/${total}`;
    const dotsWrap = document.getElementById(`carousel-dots-${postId}`);
    if (dotsWrap) {
      Array.from(dotsWrap.children).forEach((dot, dIdx) => {
        dot.classList.toggle('active', dIdx === idx);
      });
    }
  };

  function getKnownMentionSuggestions(prefixLower) {
    const map = new Map();
    const addCandidate = (uname, display) => {
      const clean = String(uname || '').trim().toLowerCase().replace(/^@/, '');
      if (!clean || clean.length < 2) return;
      if (prefixLower && !clean.includes(prefixLower)) return;
      if (!map.has(clean)) {
        map.set(clean, display || clean);
      }
    };
    Object.values(usersDirectory || {}).forEach(u => {
      if (u && u.usernameLower) addCandidate(u.usernameLower, u.username || u.usernameLower);
    });
    (allPosts || []).forEach(p => {
      if (p && p.authorUsername) addCandidate(p.authorUsername, p.alias || p.authorUsername);
    });
    addCandidate('marvelist', 'Marvelist');
    return Array.from(map.entries()).slice(0, 6);
  }

  let pfActiveMentionInput = null;
  let pfActiveMentionRange = null;

  function ensureMentionPopover() {
    let pop = document.getElementById('pfMentionPopover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'pfMentionPopover';
      pop.className = 'pf-mention-popover';
      pop.setAttribute('role', 'listbox');
      document.body.appendChild(pop);
    }
    return pop;
  }

  function hideMentionPopover() {
    const pop = document.getElementById('pfMentionPopover');
    if (pop) pop.classList.remove('open');
    pfActiveMentionInput = null;
    pfActiveMentionRange = null;
  }

  function updateMentionPopoverForInput(inputEl) {
    if (!inputEl) { hideMentionPopover(); return; }
    const val = inputEl.value || '';
    const caret = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : val.length;
    const before = val.slice(0, caret);
    const m = before.match(/(?:^|\s)@([a-zA-Z0-9_]{0,20})$/);
    if (!m) { hideMentionPopover(); return; }
    const query = (m[1] || '').toLowerCase();
    const matches = getKnownMentionSuggestions(query);
    if (matches.length === 0) { hideMentionPopover(); return; }
    const pop = ensureMentionPopover();
    const atIndex = before.lastIndexOf('@');
    pfActiveMentionInput = inputEl;
    pfActiveMentionRange = { start: atIndex, end: caret };
    pop.innerHTML = matches.map(([lower, disp], i) => `
      <button type="button" class="pf-mention-item ${i === 0 ? 'active' : ''}" onmousedown="event.preventDefault(); applyMentionSuggestion('${esc(disp)}')">
        <span>@${esc(disp)}</span>
      </button>
    `).join('');
    const rect = inputEl.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 220, rect.left + window.scrollX))}px`;
    const belowTop = rect.bottom + window.scrollY + 6;
    pop.style.top = `${belowTop}px`;
    pop.classList.add('open');
  }

  window.applyMentionSuggestion = function (username) {
    if (!pfActiveMentionInput || !pfActiveMentionRange) { hideMentionPopover(); return; }
    const el = pfActiveMentionInput;
    const val = el.value || '';
    const insert = `@${username} `;
    const nextVal = val.slice(0, pfActiveMentionRange.start) + insert + val.slice(pfActiveMentionRange.end);
    el.value = nextVal;
    const nextCaret = pfActiveMentionRange.start + insert.length;
    el.focus();
    try { el.setSelectionRange(nextCaret, nextCaret); } catch (e) {}
    hideMentionPopover();
  };

  if (!window.__pfMentionDelegateBound) {
    window.__pfMentionDelegateBound = true;
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (t && (t.id === 'postBody' || (t.classList && t.classList.contains('comment-input')))) {
        updateMentionPopoverForInput(t);
      }
    });
    document.addEventListener('blur', (e) => {
      const t = e.target;
      if (t && (t.id === 'postBody' || (t.classList && t.classList.contains('comment-input')))) {
        setTimeout(hideMentionPopover, 160);
      }
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideMentionPopover();
    });
  }

  window.toggleFollowChannel = async function (slug, e) {
    if (e) e.stopPropagation();
    const ch = getChannelBySlug(slug);
    if (!ch) return;
    const currentlyFollowing = followedChannelsSet.has(ch.slug);
    if (currentlyFollowing) {
      followedChannelsSet.delete(ch.slug);
      ch.isFollowing = false;
      ch.memberCount = Math.max(0, (Number(ch.memberCount) || 1) - 1);
      showToast(`Unfollowed c/${ch.slug}`);
    } else {
      followedChannelsSet.add(ch.slug);
      ch.isFollowing = true;
      ch.memberCount = (Number(ch.memberCount) || 0) + 1;
      showToast(`Following c/${ch.slug}`);
    }
    saveLocalChannelsState();
    const actorKey = getSocialActorKeyForChannels();
    const chFollowDocId = `__chfollow__${sanitizeFirestoreDocSegment(ch.slug, 38)}__${sanitizeFirestoreDocSegment(actorKey, 36)}`;
    if (currentlyFollowing) {
      if (firestoreChFollowsBySlug[ch.slug]) firestoreChFollowsBySlug[ch.slug].delete(actorKey);
      safeFirestoreDelete(chFollowDocId);
    } else {
      if (!firestoreChFollowsBySlug[ch.slug]) firestoreChFollowsBySlug[ch.slug] = new Set();
      firestoreChFollowsBySlug[ch.slug].add(actorKey);
      safeFirestoreSet(chFollowDocId, { docType: 'ch_follow', slug: ch.slug, actorKey, updatedAt: Date.now() });
    }
    const prevFollowing = !currentlyFollowing;
    document.querySelectorAll(`[onclick*="toggleFollowChannel('${ch.slug}'"]`).forEach(btn => {
      btn.classList.toggle('following', prevFollowing);
      btn.textContent = prevFollowing ? 'Following' : 'Follow';
    });
    renderSidePanelCounts();

    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/channels/${encodeURIComponent(ch.slug)}/follow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actorKey })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          const changed = ch.isFollowing !== Boolean(data.isFollowing) || ch.memberCount !== Number(data.memberCount);
          ch.isFollowing = Boolean(data.isFollowing);
          ch.memberCount = Math.max(Number(data.memberCount) || 0, firestoreChFollowsBySlug[ch.slug]?.size || 0);
          if (ch.isFollowing) followedChannelsSet.add(ch.slug);
          else followedChannelsSet.delete(ch.slug);
          saveLocalChannelsState();
          if (changed && (activeViewMode === 'channels' || activeViewMode === 'channel')) {
            renderAll();
          }
        }
      }
    } catch (err) {}
  };

  window.toggleFollowUser = async function (usernameRaw, e) {
    if (e) e.stopPropagation();
    const target = String(usernameRaw || '').trim().toLowerCase().replace(/^@/, '');
    if (!target) return;
    if (currentUser && currentUser.usernameLower === target) return;

    const currentlyFollowing = followedUsersSet.has(target);
    const actorKey = getSocialActorKeyForChannels();
    const uFollowDocId = `__ufollow__${sanitizeFirestoreDocSegment(target, 38)}__${sanitizeFirestoreDocSegment(actorKey, 36)}`;
    if (currentlyFollowing) {
      followedUsersSet.delete(target);
      if (firestoreUserFollowsByTarget[target]) firestoreUserFollowsByTarget[target].delete(actorKey);
      creatorFollowerCountsMap[target] = Math.max(0, (creatorFollowerCountsMap[target] || 1) - 1);
      safeFirestoreDelete(uFollowDocId);
      showToast(`Unfollowed @${target}`);
    } else {
      followedUsersSet.add(target);
      if (!firestoreUserFollowsByTarget[target]) firestoreUserFollowsByTarget[target] = new Set();
      firestoreUserFollowsByTarget[target].add(actorKey);
      creatorFollowerCountsMap[target] = (creatorFollowerCountsMap[target] || 0) + 1;
      safeFirestoreSet(uFollowDocId, { docType: 'user_follow', targetUser: target, actorKey, updatedAt: Date.now() });
      showToast(`Following @${target}`);
    }
    saveLocalChannelsState();
    const nextState = !currentlyFollowing;
    document.querySelectorAll(`[onclick*="toggleFollowUser('${target}'"]`).forEach(btn => {
      btn.classList.toggle('following', nextState);
      btn.textContent = nextState ? 'Following' : 'Follow';
    });
    renderSidePanelCounts();

    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/users/${encodeURIComponent(target)}/follow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actorKey })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          creatorFollowerCountsMap[target] = Math.max(Number(data.followerCount) || 0, firestoreUserFollowsByTarget[target]?.size || 0);
          if (Array.isArray(data.followedUsers)) {
            data.followedUsers.forEach(u => followedUsersSet.add(u));
          }
          saveLocalChannelsState();
        }
      }
    } catch (err) {}
  };

  window.togglePostVote = async function (postId, requestedDir, e) {
    if (e) e.stopPropagation();
    const post = findPostAnywhere(postId);
    if (!post) return;
    const prev = postVotesMap[postId] || { score: 0, upvotes: 0, downvotes: 0, userVote: 0 };
    const nextDir = (prev.userVote === requestedDir) ? 0 : requestedDir;
    const delta = nextDir - (prev.userVote || 0);
    postVotesMap[postId] = {
      score: (Number(prev.score) || 0) + delta,
      upvotes: Math.max(0, (Number(prev.upvotes) || 0) + (nextDir === 1 ? 1 : 0) - (prev.userVote === 1 ? 1 : 0)),
      downvotes: Math.max(0, (Number(prev.downvotes) || 0) + (nextDir === -1 ? 1 : 0) - (prev.userVote === -1 ? 1 : 0)),
      userVote: nextDir
    };
    saveLocalChannelsState();
    const actorKey = getSocialActorKeyForChannels();
    if (!firestoreVotesByPost[postId]) firestoreVotesByPost[postId] = {};
    const voteDocId = `__vote__${sanitizeFirestoreDocSegment(postId, 42)}__${sanitizeFirestoreDocSegment(actorKey, 36)}`;
    if (nextDir === 0) {
      delete firestoreVotesByPost[postId][actorKey];
      safeFirestoreDelete(voteDocId);
    } else {
      firestoreVotesByPost[postId][actorKey] = nextDir;
      safeFirestoreSet(voteDocId, { docType: 'post_vote', postId, actorKey, direction: nextDir, updatedAt: Date.now() });
    }
    if (nextDir === 1 && isNewsCardPost(post, postId)) {
      recordUserNewsInteraction(post, 'like');
    }
    updateCardInteractionsInPlace(post);

    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/posts/${encodeURIComponent(postId)}/vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actorKey, direction: nextDir })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok && !Object.keys(firestoreVotesByPost[postId] || {}).length) {
          postVotesMap[postId] = {
            score: Number(data.score) || 0,
            upvotes: Number(data.upvotes) || 0,
            downvotes: Number(data.downvotes) || 0,
            userVote: Number(data.userVote) || 0
          };
          saveLocalChannelsState();
          updateCardInteractionsInPlace(post);
        }
      }
    } catch (err) {}
  };

  window.openPublicChannel = function (slug, tab = 'posts') {
    const ch = getChannelBySlug(slug);
    if (!ch) {
      showToast('Channel not found.');
      return;
    }
    activeChannelSlug = ch.slug;
    activeChannelTab = tab || 'posts';
    activeViewMode = 'channel';
    activeFilter = 'all';
    shouldAnimateFeedCards = false;
    toggleSidePanel(false);
    document.body.classList.remove('top-banner-hidden', 'pm-fullscreen-open');
    renderAll();
    if (window.scrollY > 60) window.scrollTo(0, 0);
  };

  window.openChannelsDirectory = function () {
    activeViewMode = 'channels';
    activeFilter = 'all';
    shouldAnimateFeedCards = false;
    toggleSidePanel(false);
    document.body.classList.remove('top-banner-hidden', 'pm-fullscreen-open');
    renderAll();
    if (window.scrollY > 60) window.scrollTo(0, 0);
  };

  window.openFollowingFeed = function () {
    activeViewMode = 'board';
    activeFilter = 'all';
    activeBoardScope = 'following';
    shouldAnimateFeedCards = false;
    toggleSidePanel(false);
    document.body.classList.remove('top-banner-hidden', 'pm-fullscreen-open');
    renderAll();
    if (window.scrollY > 60) window.scrollTo(0, 0);
  };

  window.setBoardScope = function (scope) {
    if (scope === 'channels') {
      window.openChannelsDirectory();
      return;
    }
    activeViewMode = 'board';
    if (activeFilter === 'news') activeFilter = 'all';
    activeBoardScope = scope === 'following' ? 'following' : 'all';
    shouldAnimateFeedCards = false;
    renderAll();
  };

  window.setBoardSort = function (sortMode) {
    if (!['hot', 'new', 'top'].includes(sortMode)) return;
    activeBoardSort = sortMode;
    shouldAnimateFeedCards = false;
    renderFeed();
  };

  window.setChannelTab = function (tab) {
    if (!['posts', 'media', 'about'].includes(tab)) return;
    activeChannelTab = tab;
    renderFeed();
  };

  window.setChannelDirSort = function (sortMode) {
    if (!['trending', 'popular', 'new'].includes(sortMode)) return;
    channelDirectorySort = sortMode;
    if (activeViewMode === 'channels') renderFeed();
  };

  window.setChannelDirCategory = function (cat) {
    channelDirectoryCategory = cat || 'all';
    if (activeViewMode === 'channels') renderFeed();
  };

  window.clearChannelDirSearch = function () {
    channelDirectorySearch = '';
    const inp = document.getElementById('channelDirSearchInput');
    if (inp) { inp.value = ''; inp.focus(); }
    window.handleChannelDirSearch('');
  };

  function getChannelCategoryBucket(ch) {
    const slug = String(ch?.slug || '').toLowerCase();
    const sectors = Array.isArray(ch?.linkedNewsSectors) ? ch.linkedNewsSectors : [];
    const blob = `${slug} ${ch?.name || ''} ${ch?.tagline || ''}`.toLowerCase();
    if (slug.includes('gaming') || sectors.includes('games') || /game|gta|console|pc/.test(blob)) return 'gaming';
    if (slug.includes('cinema') || sectors.some(s => ['hollywood', 'bollywood', 'marvel'].includes(s)) || /movie|film|cinema|mcu/.test(blob)) return 'cinema';
    if (slug.includes('ai') || sectors.some(s => ['ai', 'tech'].includes(s)) || /\bai\b|tech|llm|code|builder/.test(blob)) return 'ai';
    if (slug.includes('science') || sectors.some(s => ['science', 'facts'].includes(s)) || /science|space|physics|fact/.test(blob)) return 'science';
    return 'community';
  }

  function getFilteredSortedChannels(queryOverride) {
    const q = (queryOverride !== undefined ? queryOverride : (channelDirectorySearch || searchQuery || '')).trim().toLowerCase();
    let list = (publicChannelsList || []).filter(ch => {
      if (!ch) return false;
      if (channelDirectoryCategory && channelDirectoryCategory !== 'all') {
        if (getChannelCategoryBucket(ch) !== channelDirectoryCategory) return false;
      }
      if (!q) return true;
      return `${ch.name} ${ch.slug} ${ch.tagline} ${ch.description}`.toLowerCase().includes(q);
    });
    list = [...list].sort((a, b) => {
      if (channelDirectorySort === 'popular') {
        return (Number(b.memberCount) || 0) - (Number(a.memberCount) || 0);
      }
      if (channelDirectorySort === 'new') {
        return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
      }
      const sa = Number(a.trendingScore) || (getPostsForPublicChannel(a.slug).length * 10 + (Number(a.memberCount) || 0) * 0.4);
      const sb = Number(b.trendingScore) || (getPostsForPublicChannel(b.slug).length * 10 + (Number(b.memberCount) || 0) * 0.4);
      return sb - sa;
    });
    return list;
  }

  function buildChannelDirectoryCardsHTML(matchingChannels) {
    if (!matchingChannels || matchingChannels.length === 0) {
      return `
        <div class="empty-state" style="grid-column:1/-1;">
          <span class="empty-icon">#</span>
          <p>No public channels match "${esc(channelDirectorySearch || searchQuery)}". Launch it yourself!</p>
          <button type="button" class="btn-create-channel-primary" style="margin-top:0.65rem;" onclick="openCreateChannelModal()">+ Create Channel</button>
        </div>
      `;
    }
    return matchingChannels.map((ch, idx) => {
      const isFollowing = followedChannelsSet.has(ch.slug);
      const postCount = Math.max(Number(ch.postCount) || 0, getPostsForPublicChannel(ch.slug).length);
      const isHot = channelDirectorySort === 'trending' && idx < 2 && ((Number(ch.trendingScore) || 0) > 0 || postCount > 0);
      const coverStyle = ch.coverImage
        ? `background-image:url('${esc(ch.coverImage)}');`
        : `background:${ch.coverGradient || ch.accent || '#c84b2f'};`;
      return `
        <div class="channel-dir-card" data-channel-slug="${esc(ch.slug)}" onclick="openPublicChannel('${esc(ch.slug)}', 'posts')">
          <div class="channel-dir-cover" style="${coverStyle}"></div>
          <div class="channel-dir-body">
            <div class="channel-dir-top">
              <div class="channel-dir-emblem" style="background:${esc(ch.accent || '#c84b2f')};">${esc(ch.icon || '✦')}</div>
              <button
                type="button"
                class="btn-follow-toggle ${isFollowing ? 'following' : ''}"
                onclick="toggleFollowChannel('${esc(ch.slug)}', event)"
              >${isFollowing ? 'Following' : 'Follow'}</button>
            </div>
            <div class="channel-dir-name">${esc(ch.name)}${ch.verified ? ' ✓' : ''}${isHot ? `<span class="channel-trending-tag">▲ Trending</span>` : ''}</div>
            <div class="channel-dir-meta">c/${esc(ch.slug)} · ${Number(ch.memberCount || 0).toLocaleString()} followers · ${postCount} post${postCount !== 1 ? 's' : ''}</div>
            <div class="channel-dir-desc">${esc(ch.tagline || ch.description || '')}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  window.handleChannelDirSearch = function (val) {
    channelDirectorySearch = String(val || '');
    const clearBtn = document.getElementById('channelDirClearBtn');
    if (clearBtn) clearBtn.style.display = channelDirectorySearch ? 'inline-flex' : 'none';
    const grid = document.getElementById('channelDirectoryGrid');
    const feedCount = document.getElementById('feedCount');
    if (activeViewMode === 'channels' && grid) {
      const q = (channelDirectorySearch || searchQuery || '').trim().toLowerCase();
      const matchingChannels = getFilteredSortedChannels(q);
      if (feedCount) {
        feedCount.textContent = `${matchingChannels.length} public channel${matchingChannels.length !== 1 ? 's' : ''}`;
      }
      grid.innerHTML = buildChannelDirectoryCardsHTML(matchingChannels);
      scheduleFramerCardStagger(grid, {
        selector: '.channel-dir-card',
        viewKey: `channels|${channelDirectorySort}|${channelDirectoryCategory}|${q}`,
        staggerStep: 0.042,
        startDelay: 0.01,
        yOffset: 16,
        fromScale: 0.978,
        forceAll: true
      });
      return;
    }
    renderFeed();
  };

  window.sharePublicChannel = function (slug) {
    const ch = getChannelBySlug(slug);
    if (!ch) return;
    const host = String(window.location.hostname || '').toLowerCase();
    const isBundled = host === 'appassets.androidplatform.net' || !window.location.origin || window.location.origin.startsWith('file:');
    const origin = isBundled ? LIVE_WEB_ORIGIN : window.location.origin;
    const shareUrl = `${origin}/?channel=${encodeURIComponent(ch.slug)}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(shareUrl).then(() => {
        showToast(`Copied link to c/${ch.slug}`);
      }).catch(() => {
        showToast(`Channel link: ${shareUrl}`);
      });
    } else {
      showToast(`Channel link: ${shareUrl}`);
    }
  };

  window.openCreateChannelModal = function () {
    if (!currentUser || !currentUser.usernameLower) {
      showToast('Please sign in to create a public channel.');
      openAuthModal('login');
      return;
    }
    const errEl = document.getElementById('createChannelError');
    if (errEl) { errEl.textContent = ''; errEl.classList.remove('show'); }
    ['newChannelName', 'newChannelSlug', 'newChannelTagline', 'newChannelDesc', 'newChannelRules'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.value = '';
        if (id === 'newChannelSlug') el.dataset.manualEdit = '';
      }
    });
    newChannelDraftIcon = '✦';
    newChannelDraftAccent = '#c84b2f';
    document.querySelectorAll('#newChannelIconPresets .channel-icon-preset-btn').forEach((b, idx) => b.classList.toggle('active', idx === 0));
    document.querySelectorAll('#newChannelAccentSwatches .channel-accent-swatch').forEach((b, idx) => b.classList.toggle('active', idx === 0));
    openModalWithMotion('createChannelModalBackdrop');
  };

  window.closeCreateChannelModal = function () {
    closeModalWithMotion('createChannelModalBackdrop');
  };

  window.handleCreateChannelBackdropClick = function (e) {
    if (e.target.id === 'createChannelModalBackdrop') closeCreateChannelModal();
  };

  window.syncNewChannelSlugPreview = function () {
    const nameVal = document.getElementById('newChannelName')?.value || '';
    const slugEl = document.getElementById('newChannelSlug');
    if (!slugEl || slugEl.dataset.manualEdit === '1') return;
    slugEl.value = nameVal.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
  };

  window.pickNewChannelIcon = function (icon, btn) {
    newChannelDraftIcon = icon || '✦';
    document.querySelectorAll('#newChannelIconPresets .channel-icon-preset-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  };

  window.pickNewChannelAccent = function (hex, btn) {
    newChannelDraftAccent = hex || '#c84b2f';
    document.querySelectorAll('#newChannelAccentSwatches .channel-accent-swatch').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
  };

  window.submitCreateChannel = async function () {
    if (!currentUser || !currentUser.usernameLower) {
      closeCreateChannelModal();
      showToast('Please sign in to create a public channel.');
      openAuthModal('login');
      return;
    }
    const errEl = document.getElementById('createChannelError');
    const showErr = (msg) => {
      if (errEl) { errEl.textContent = msg; errEl.classList.add('show'); }
      else showToast(msg);
    };
    const name = (document.getElementById('newChannelName')?.value || '').trim();
    const slug = (document.getElementById('newChannelSlug')?.value || '').trim();
    const tagline = (document.getElementById('newChannelTagline')?.value || '').trim();
    const description = (document.getElementById('newChannelDesc')?.value || '').trim();
    const rules = (document.getElementById('newChannelRules')?.value || '').trim();

    if (name.length < 2) {
      showErr('Please enter a channel name (at least 2 characters).');
      return;
    }

    const btn = document.getElementById('btnSubmitNewChannel');
    if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
    const cleanSlug = (slug || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || ('ch-' + Date.now().toString(36));
    const localChObj = {
      slug: cleanSlug,
      name: name.slice(0, 42),
      tagline: tagline.slice(0, 110),
      description: description.slice(0, 500),
      icon: newChannelDraftIcon || '✦',
      accent: newChannelDraftAccent || '#c84b2f',
      rules: rules ? rules.split(/\n+/).map(r => r.trim()).filter(Boolean).slice(0, 8) : ['Keep conversations respectful and constructive.'],
      creatorUsername: currentUser.usernameLower,
      createdAt: Date.now(),
      memberCount: 1,
      postCount: 0,
      isFollowing: true
    };
    try {
      const savedFs = await safeFirestoreSet(`__chdef__${sanitizeFirestoreDocSegment(cleanSlug, 48)}`, {
        docType: 'channel_def',
        ...localChObj
      });
      const actorKey = getSocialActorKeyForChannels();
      safeFirestoreSet(`__chfollow__${sanitizeFirestoreDocSegment(cleanSlug, 38)}__${sanitizeFirestoreDocSegment(actorKey, 36)}`, {
        docType: 'ch_follow',
        slug: cleanSlug,
        actorKey,
        updatedAt: Date.now()
      });

      let resolvedChannel = localChObj;
      try {
        const res = await fetch(`${getApiBaseOrigin()}/api/channels`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            slug: cleanSlug,
            tagline,
            description,
            icon: newChannelDraftIcon,
            accent: newChannelDraftAccent,
            rules,
            actorKey,
            creatorUsername: currentUser.usernameLower
          })
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok && data.channel) {
            resolvedChannel = data.channel;
            if (data.state && Array.isArray(data.state.channels)) {
              publicChannelsList = data.state.channels;
            }
          }
        }
      } catch (apiErr) {
        if (!savedFs && getChannelBySlug(cleanSlug)) {
          showErr('A channel with that handle already exists.');
          return;
        }
      }

      firestoreChannelsBySlug[resolvedChannel.slug] = resolvedChannel;
      if (!getChannelBySlug(resolvedChannel.slug)) {
        publicChannelsList.unshift(resolvedChannel);
      }
      followedChannelsSet.add(resolvedChannel.slug);
      saveLocalChannelsState();
      renderChannelSelectOptions();
      closeCreateChannelModal();
      showToast(`Created public channel c/${resolvedChannel.slug}!`);
      window.openPublicChannel(resolvedChannel.slug, 'posts');
    } catch (e) {
      showErr('Could not create channel right now.');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Create Channel →'; }
    }
  };

  function getApiBaseOrigin() {
    const host = String(window.location.hostname || '').toLowerCase();
    if (
      host === 'appassets.androidplatform.net' ||
      host === 'paperflow.hs.vc' ||
      !window.location.origin ||
      window.location.origin.startsWith('file:')
    ) {
      return CLOUD_API_ORIGIN;
    }
    return '';
  }

  window.toggleSideAppDropdown = function (event) {
    if (event) event.stopPropagation();
    const wrap = document.getElementById('sideAppDropdownWrap');
    const btn = document.getElementById('sideBtnAppDropdown');
    if (!wrap) return;
    const isOpen = wrap.classList.toggle('open');
    if (btn) btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  };

  function syncUserActiveNotificationIdentity() {
    const unameLower = currentUser?.usernameLower || 'guest';
    try {
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: 'SYNC_NOTIF_USER',
          usernameLower: unameLower
        });
      }
    } catch (e) {}
    try {
      if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.setNotificationUser === 'function') {
        window.PaperFlowAndroid.setNotificationUser(unameLower);
      }
    } catch (e) {}
  }

  function loadSessionUser() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.username && parsed.usernameLower) return parsed;
    } catch (e) {}
    return null;
  }

  function saveSessionUser(user) {
    currentUser = user;
    try {
      if (user) {
        localStorage.setItem(SESSION_KEY, JSON.stringify(user));
      } else {
        localStorage.removeItem(SESSION_KEY);
      }
    } catch (e) {}
    localStarredSet = loadLocalStarredSet();
    localLikedNewsSet = loadLocalLikedNewsSet();
    starredPostsArchiveMap = loadStarredPostsArchiveMap();
    Object.keys(starredPostsArchiveMap || {}).forEach(id => localStarredSet.add(id));
    restoreStarredArchiveFromIndexedDB();
    userNewsDb = loadUserNewsDb();
    hasSyncedNewsOnThisVisit = false;
    window.resetLockedNewsScores();
    loadLocalChannelsState();
    fetchAndSyncPublicChannels();

    if (user) {
      const myActorKey = `user_${user.usernameLower}`;
      const legacyActorKey = `user:${user.usernameLower}`;
      Object.keys(starsByPost).forEach(pId => {
        if ((starsByPost[pId] || []).some(s => s.actorKey === myActorKey || s.actorKey === legacyActorKey)) {
          localStarredSet.add(pId);
        }
      });
      saveLocalStarredSet();
      // Merge remote Firestore user news database if available (read-only legacy fallback)
      const remoteDb = remoteUserNewsDatabases[user.usernameLower];
      if (remoteDb && (remoteDb.updatedAt || 0) > (userNewsDb.updatedAt || 0)) {
        userNewsDb = remoteDb;
        saveUserNewsDb();
      }
      // Queue decryption of any loaded Paper Messages or Requests for this signed-in user
      Object.values(msgRequestsByPair).forEach(req => {
        if (req.status !== 'blocked') {
          queueDecryptPaperRecord(req.docId, req.encryptedNote || '', req.fromUser, req.toUser);
        }
      });
      Object.values(paperMessagesByPair).forEach(list => {
        list.forEach(m => {
          queueDecryptPaperRecord(m.docId, m.encryptedBody || '', m.fromUser, m.toUser);
        });
      });
    }
    syncUserActiveNotificationIdentity();
    if (swRegistration) registerPushNotifications(swRegistration);
    seenReplyIdsSet = loadSeenReplyIdsSet();
    if (!user && (activeViewMode === 'my-flows' || activeViewMode === 'replies' || activeViewMode === 'messages' || activeViewMode === 'reports')) {
      activeViewMode = 'board';
      activeChatPeerLower = null;
    }
    if (user && !isDeveloperUser(user.usernameLower) && activeViewMode === 'reports') {
      activeViewMode = 'board';
    }
    renderAuthUI();
    syncNotificationUI();
    renderAll();
  }

  function getOrCreateGuestToken() {
    try {
      let tk = localStorage.getItem(GUEST_TOKEN_KEY);
      if (!tk) {
        tk = 'guest_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
        localStorage.setItem(GUEST_TOKEN_KEY, tk);
      }
      return tk;
    } catch (e) {
      return 'guest_session';
    }
  }

  // ── DARK MODE TOGGLE ────────────────────────────────────────────────────────
  function syncDarkModeUI() {
    const isDark = document.body.classList.contains('dark-mode');
    const pill = document.getElementById('darkModeStatusPill');
    const label = document.getElementById('darkModeLabel');
    if (pill) pill.textContent = isDark ? 'ON' : 'OFF';
    if (label) label.textContent = isDark ? '☀️ Dark Mode' : '🌙 Dark Mode';
    try {
      if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.setDarkMode === 'function') {
        window.PaperFlowAndroid.setDarkMode(isDark);
      }
    } catch (e) {}
  }

  siriGlowTimer = null;
  function triggerSiriThemeGlow() {
    const overlay = document.getElementById('siriThemeGlowOverlay');
    if (!overlay) return;
    if (siriGlowTimer) clearTimeout(siriGlowTimer);
    overlay.classList.remove('active');
    void overlay.offsetWidth;
    overlay.classList.add('active');
    siriGlowTimer = setTimeout(() => {
      overlay.classList.remove('active');
    }, 1480);
  }

  window.toggleDarkMode = function () {
    const isDark = !document.body.classList.contains('dark-mode');
    triggerSiriThemeGlow();
    document.body.classList.toggle('dark-mode', isDark);
    try {
      localStorage.setItem(DARK_MODE_KEY, isDark ? 'true' : 'false');
    } catch (e) {}
    syncDarkModeUI();
    showToast(isDark ? 'Dark mode enabled' : 'Light mode enabled');
  };

  syncDarkModeUI();

  // ── MOBILE & LAPTOP REPLY NOTIFICATIONS SYSTEM ──────────────────────────────
  const NOTIF_ENABLED_KEY = 'paperflow_reply_notif_enabled_v1';
  const SEEN_REPLIES_PREFIX = 'paperflow_seen_replies_v1_';
  swRegistration = null;
  hasInitialSnapshotLoaded = false;

  function urlB64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  async function registerPushNotifications(reg) {
    if (!reg || !('pushManager' in reg)) return;
    try {
      const origin = getApiBaseOrigin() || window.location.origin;

      const res = await fetch(origin + '/api/push-vapid-public-key');
      if (!res.ok) return;
      const { publicKey } = await res.json();
      if (!publicKey) return;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        if ('Notification' in window && Notification.permission === 'granted') {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlB64ToUint8Array(publicKey)
          });
        }
      }

      if (sub) {
        await fetch(origin + '/api/push-subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: sub,
            usernameLower: currentUser?.usernameLower || 'guest'
          })
        });
      }

      // Register Periodic Background Sync for constant flow checks when app is closed
      if ('periodicSync' in reg) {
        try {
          const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
          if (status.state === 'granted') {
            await reg.periodicSync.register('paperflow-background-sync', {
              minInterval: 15 * 60 * 1000
            });
          }
        } catch (e) {}
      }
    } catch (e) {}
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(reg => {
      swRegistration = reg;
      registerPushNotifications(reg);
    }).catch(() => {});

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'OPEN_REPLIED_FLOW' && event.data.postId) {
        jumpToFlowFromReply(event.data.postId);
      }
    });
  }

  function getSeenRepliesStorageKey() {
    const actor = currentUser ? `user_${currentUser.usernameLower}` : guestToken;
    return SEEN_REPLIES_PREFIX + actor;
  }

  function loadSeenReplyIdsSet() {
    try {
      const raw = localStorage.getItem(getSeenRepliesStorageKey());
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return new Set(arr);
      }
    } catch (e) {}
    return new Set();
  }

  let seenReplyIdsSet = loadSeenReplyIdsSet();

  function saveSeenReplyIdsSet() {
    try {
      const arr = Array.from(seenReplyIdsSet).slice(-500);
      localStorage.setItem(getSeenRepliesStorageKey(), JSON.stringify(arr));
    } catch (e) {}
  }

  function isReplyNotifPreferenceEnabled() {
    try {
      const val = localStorage.getItem(NOTIF_ENABLED_KEY);
      if (val === 'false') return false;
      return true;
    } catch (e) {
      return true;
    }
  }

  const NOTIF_PERM_CONFIRMED_KEY = 'paperflow_notif_perm_confirmed_v2';
  const NOTIF_BANNER_DISMISSED_KEY = 'paperflow_notif_banner_dismissed_v2';

  function syncNotificationUI() {
    const pill = document.getElementById('notifStatusPill');
    const menuLabel = document.getElementById('notifMenuLabel');
    const banner = document.getElementById('notifPermissionPromptBanner');
    const prefEnabled = isReplyNotifPreferenceEnabled();
    const isNativeApp = Boolean(window.PaperFlowAndroid);
    const hasAPI = 'Notification' in window;
    const perm = hasAPI ? Notification.permission : 'default';
    const appPermConfirmed = localStorage.getItem(NOTIF_PERM_CONFIRMED_KEY) === 'true';

    let statusText = 'ON';
    let isActive = prefEnabled;
    if (!prefEnabled) {
      statusText = 'MUTED';
      isActive = false;
    } else if (isNativeApp && !appPermConfirmed) {
      statusText = 'ALLOW';
    } else if (!isNativeApp && hasAPI && perm === 'default') {
      statusText = 'ALLOW';
    } else if (!isNativeApp && hasAPI && perm === 'denied') {
      statusText = 'IN-APP';
    }

    if (pill) pill.textContent = statusText;
    if (menuLabel) {
      menuLabel.textContent = isActive ? '🔔 Reply Alerts' : '🔕 Reply Alerts';
    }

    if (banner) {
      const dismissed = sessionStorage.getItem(NOTIF_BANNER_DISMISSED_KEY) === 'true';
      const needsPrompt = prefEnabled && !dismissed && (
        (isNativeApp && !appPermConfirmed) ||
        (!isNativeApp && hasAPI && perm === 'default')
      );
      banner.classList.toggle('show', needsPrompt);
    }
  }

  window.dismissNotifPermissionBanner = function () {
    try {
      sessionStorage.setItem(NOTIF_BANNER_DISMISSED_KEY, 'true');
    } catch (e) {}
    const banner = document.getElementById('notifPermissionPromptBanner');
    if (banner) banner.classList.remove('show');
  };

  window.promptAndEnableNotificationsNow = async function () {
    try {
      localStorage.setItem(NOTIF_ENABLED_KEY, 'true');
      localStorage.setItem(NOTIF_PERM_CONFIRMED_KEY, 'true');
    } catch (e) {}
    const banner = document.getElementById('notifPermissionPromptBanner');
    if (banner) banner.classList.remove('show');

    // Request Android 13+ runtime POST_NOTIFICATIONS permission & send test OS notification
    if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
      try {
        window.PaperFlowAndroid.showNotification('REQ_PERM', '', '');
      } catch (e) {}
      setTimeout(() => {
        sendSystemAndInAppReplyNotification({
          title: 'Paper Flow Notifications Active 🔔',
          body: 'Notifications are now enabled for replies, messages, and developer flows.',
          postId: ''
        });
      }, 650);
    }

    await requestBrowserNotificationPermission(false);
    syncNotificationUI();
  };

  window.requestBrowserNotificationPermission = async function (silent = false) {
    // Always trigger Android native OS POST_NOTIFICATIONS runtime permission dialog if in native APK
    if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
      try {
        window.PaperFlowAndroid.showNotification('REQ_PERM', '', '');
        localStorage.setItem(NOTIF_PERM_CONFIRMED_KEY, 'true');
      } catch (e) {}
      if (!silent) {
        showToast('Notifications enabled! 🔔');
        setTimeout(() => {
          sendSystemAndInAppReplyNotification({
            title: 'Paper Flow Notifications Active 🔔',
            body: 'You will now receive notifications for developer updates, replies, and messages.',
            postId: ''
          });
        }, 500);
      }
      syncNotificationUI();
      return true;
    }

    if (!('Notification' in window)) {
      if (!silent) showToast('Live reply notifications enabled!');
      syncNotificationUI();
      return false;
    }
    if (Notification.permission === 'granted') {
      try { localStorage.setItem(NOTIF_PERM_CONFIRMED_KEY, 'true'); } catch (e) {}
      syncNotificationUI();
      return true;
    }
    if (Notification.permission === 'denied') {
      if (!silent) {
        showToast('Browser blocked OS popups — live in-app & sound alerts are active!');
      }
      syncNotificationUI();
      return false;
    }
    try {
      const result = await Notification.requestPermission();
      syncNotificationUI();
      if (result === 'granted') {
        try { localStorage.setItem(NOTIF_PERM_CONFIRMED_KEY, 'true'); } catch (e) {}
        if (swRegistration) registerPushNotifications(swRegistration);
        if (!silent) {
          showToast('Mobile & laptop reply notifications enabled! 🔔');
          sendSystemAndInAppReplyNotification({
            title: 'Paper Flow Notifications Active 🔔',
            body: `You will now receive notifications for developer updates and replies even when Paper Flow is not running.`,
            postId: null
          });
        }
        return true;
      }
    } catch (e) {}
    syncNotificationUI();
    return false;
  };

  window.toggleReplyNotifications = async function () {
    const isNativeApp = Boolean(window.PaperFlowAndroid);
    const appPermConfirmed = localStorage.getItem(NOTIF_PERM_CONFIRMED_KEY) === 'true';
    if (isNativeApp && !appPermConfirmed) {
      await window.promptAndEnableNotificationsNow();
      return;
    }

    const hasAPI = 'Notification' in window;
    if (hasAPI && Notification.permission === 'default') {
      localStorage.setItem(NOTIF_ENABLED_KEY, 'true');
      await requestBrowserNotificationPermission(false);
      return;
    }

    const currentlyEnabled = isReplyNotifPreferenceEnabled();
    const nextState = !currentlyEnabled;
    try {
      localStorage.setItem(NOTIF_ENABLED_KEY, nextState ? 'true' : 'false');
    } catch (e) {}
    syncNotificationUI();

    if (nextState) {
      showToast('Reply notifications enabled 🔔');
      await requestBrowserNotificationPermission(false);
    } else {
      showToast('Reply notifications muted 🔕');
    }
  };

  // Automatically request Android runtime notification permission on app launch so notifications work immediately
  setTimeout(() => {
    if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
      try {
        window.PaperFlowAndroid.showNotification('REQ_PERM', '', '');
      } catch (e) {}
    }
    syncNotificationUI();
  }, 1200);

  function playNotificationChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;

      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const gain = ctx.createGain();

      osc1.type = 'sine';
      osc2.type = 'triangle';
      osc1.frequency.setValueAtTime(587.33, now);       // D5
      osc1.frequency.setValueAtTime(880, now + 0.11);   // A5
      osc2.frequency.setValueAtTime(293.66, now);       // D4
      osc2.frequency.setValueAtTime(440, now + 0.11);   // A4

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(ctx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.4);
      osc2.stop(now + 0.4);
    } catch (e) {}
  }

  function showInAppOSNotificationCard({ title, body, postId }) {
    let stack = document.getElementById('osNotificationStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'osNotificationStack';
      stack.className = 'os-notification-stack';
      document.body.appendChild(stack);
    }

    const isPm = Boolean(postId && (String(postId).startsWith('pm:') || String(postId).startsWith('pm_')));
    const card = document.createElement('div');
    card.className = 'os-notification-card';
    card.innerHTML = `
      <div class="os-notif-icon">${isPm ? '🔒' : '💬'}</div>
      <div class="os-notif-body">
        <div class="os-notif-meta">
          <span>${isPm ? 'Paper Messages · Encrypted' : 'Paper Flow · Reply Alert'}</span>
          <span>Now</span>
        </div>
        <div class="os-notif-title">${esc(title)}</div>
        <div class="os-notif-text">${esc(body)}</div>
      </div>
      <button type="button" class="os-notif-close" aria-label="Dismiss notification">✕</button>
    `;

    const closeBtn = card.querySelector('.os-notif-close');
    const dismiss = () => {
      card.style.opacity = '0';
      card.style.transform = 'translateY(-12px) scale(0.95)';
      setTimeout(() => card.remove(), 240);
    };

    closeBtn.onclick = (ev) => {
      ev.stopPropagation();
      dismiss();
    };

    card.onclick = () => {
      dismiss();
      if (postId) {
        jumpToFlowFromReply(postId);
      }
    };

    stack.appendChild(card);
    setTimeout(dismiss, 7500);
  }

  async function sendSystemAndInAppReplyNotification({ title, body, postId }) {
    if (!isReplyNotifPreferenceEnabled()) return;

    playNotificationChime();
    showInAppOSNotificationCard({ title, body, postId });

    if ('vibrate' in navigator) {
      try { navigator.vibrate([180, 80, 180]); } catch (e) {}
    }
    try {
      if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.vibrate === 'function') {
        window.PaperFlowAndroid.vibrate(200);
      }
      if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
        window.PaperFlowAndroid.showNotification(String(title || 'Paper Flow'), String(body || ''), String(postId || ''));
      }
    } catch (e) {}

    if ('Notification' in window && Notification.permission === 'granted') {
      const notifOptions = {
        body,
        tag: postId ? `paperflow-reply-${postId}-${Date.now()}` : `paperflow-notif-${Date.now()}`,
        renotify: true,
        vibrate: [180, 80, 180],
        data: { postId }
      };

      let shownViaSW = false;
      if (swRegistration && typeof swRegistration.showNotification === 'function') {
        try {
          await swRegistration.showNotification(title, notifOptions);
          shownViaSW = true;
        } catch (e) {}
      }

      if (!shownViaSW) {
        try {
          const n = new Notification(title, notifOptions);
          n.onclick = () => {
            window.focus();
            n.close();
            if (postId) jumpToFlowFromReply(postId);
          };
        } catch (e) {}
      }
    }
  }

  syncNotificationUI();

  TAG_LABELS = {
    all: 'All Flows',
    other: 'General',
    confession: 'Confession',
    story: 'Story',
    opinion: 'Opinion',
    news: 'News',
    question: 'Question',
    updates: '⚡ Updates'
  };

  function getEffectivePostCategory(post) {
    if (post.customCategory === 'updates' || post.tag === 'updates') {
      return 'updates';
    }
    return post.tag || 'other';
  }

  // ── HEADER DATE ─────────────────────────────────────────────────────────────
  const d = new Date();
  document.getElementById('headerDate').innerHTML = `${d.toDateString()}<br>Vol. 1 — Free Press`;

  // ── FLOATING SEARCH BUBBLE HANDLERS ─────────────────────────────────────────
  window.toggleFloatingSearch = function (e) {
    if (e) e.stopPropagation();
    const bubble = document.getElementById('floatingSearchBubble');
    const inp = document.getElementById('searchInput');
    if (!bubble) return;

    if (!isSearchBubbleOpen) {
      isSearchBubbleOpen = true;
      bubble.classList.add('expanded');
      setTimeout(() => inp?.focus(), 120);
    } else if (!searchQuery) {
      isSearchBubbleOpen = false;
      bubble.classList.remove('expanded');
    } else {
      inp?.focus();
    }
  };

  window.closeOrClearFloatingSearch = function (e) {
    if (e) e.stopPropagation();
    const inp = document.getElementById('searchInput');
    const bubble = document.getElementById('floatingSearchBubble');
    if (searchQuery) {
      if (inp) inp.value = '';
      searchQuery = '';
      renderFeed();
      inp?.focus();
    } else {
      isSearchBubbleOpen = false;
      bubble?.classList.remove('expanded');
    }
  };

  window.handleSearchInput = function () {
    const inp = document.getElementById('searchInput');
    searchQuery = (inp?.value || '').trim();
    renderFeed();
  };

  window.clearSearchInput = function () {
    const inp = document.getElementById('searchInput');
    if (inp) inp.value = '';
    searchQuery = '';
    renderFeed();
  };

  document.addEventListener('click', (e) => {
    const bubble = document.getElementById('floatingSearchBubble');
    if (isSearchBubbleOpen && bubble && !bubble.contains(e.target) && !searchQuery) {
      isSearchBubbleOpen = false;
      bubble.classList.remove('expanded');
    }
  });

  // ── VIEW MODE NAVIGATION & DIRECTIONAL SCREEN SWIPE ANIMATIONS ────────────
  shouldAnimateFeedCards = true;
  screenSwipeCleanupTimer = null;
  swipeAnimPhase = false;

  function getScreenSlotIndex(mode, filter) {
    if (mode === 'board') {
      return filter === 'news' ? 1 : 0;
    }
    if (mode === 'channels' || mode === 'channel') return 0.5;
    if (mode === 'my-flows') return 2;
    if (mode === 'starred') return 2.5;
    if (mode === 'replies') return 3;
    if (mode === 'messages') return 4;
    if (mode === 'reports') return 5;
    return 0;
  }

  function triggerScreenSwipeAnimation(direction = 'right', isMessagesTarget = false) {
    const targetEl = isMessagesTarget
      ? document.getElementById('paperMessagesShell')
      : document.getElementById('feed');
    if (!targetEl) return;

    // Clear any residual inline drag transform/transition so CSS keyframes run uncontested on GPU
    targetEl.style.transition = '';
    targetEl.style.transform = '';

    swipeAnimPhase = !swipeAnimPhase;
    const suffix = swipeAnimPhase ? 'a' : 'b';
    const animClass = direction === 'left'
      ? `screen-swipe-from-left-${suffix}`
      : `screen-swipe-from-right-${suffix}`;

    targetEl.classList.remove(
      'screen-swipe-from-right',
      'screen-swipe-from-left',
      'screen-swipe-from-right-a',
      'screen-swipe-from-right-b',
      'screen-swipe-from-left-a',
      'screen-swipe-from-left-b'
    );
    targetEl.classList.add(animClass);

    clearTimeout(screenSwipeCleanupTimer);
    screenSwipeCleanupTimer = setTimeout(() => {
      targetEl.classList.remove(
        'screen-swipe-from-right',
        'screen-swipe-from-left',
        'screen-swipe-from-right-a',
        'screen-swipe-from-right-b',
        'screen-swipe-from-left-a',
        'screen-swipe-from-left-b'
      );
      targetEl.style.willChange = '';
    }, 115);
  }

  window.switchViewMode = function (mode, filterOverride) {
    if ((mode === 'my-flows' || mode === 'replies' || mode === 'messages') && !currentUser) {
      toggleSidePanel(false);
      showToast(mode === 'messages'
        ? 'Please sign in with your unique username to use Paper Messages!'
        : 'Please sign in to view your flows and replies!');
      openAuthModal('login');
      return;
    }
    if (mode === 'reports' && (!currentUser || !isDeveloperUser(currentUser.usernameLower))) {
      toggleSidePanel(false);
      showToast('Only @Marvelist (Developer) can access the Reports section.');
      return;
    }

    const prevSlot = getScreenSlotIndex(activeViewMode, activeFilter);
    let nextFilter = activeFilter;
    if (filterOverride) {
      nextFilter = filterOverride;
    } else if (mode === 'board' && activeFilter === 'news') {
      nextFilter = 'all';
    }
    const nextSlot = getScreenSlotIndex(mode, nextFilter);
    const swipeDir = nextSlot >= prevSlot ? 'right' : 'left';
    const isResettingBoardScope = (mode === 'board' && nextFilter === 'all' && activeBoardScope !== 'all');
    const isSwitchingScreen = (activeViewMode !== mode) || (activeFilter !== nextFilter) || isResettingBoardScope;

    if (!isSwitchingScreen) {
      // Reached the end of the navigation stack! Tapping the current tab fires high-intensity elastic bounce
      if (mode === 'board' && (nextFilter === 'all' || !nextFilter)) {
        if (typeof window.triggerLiquidTaskbarEdgeBounce === 'function') {
          window.triggerLiquidTaskbarEdgeBounce('start');
        }
      } else if (mode === 'messages') {
        if (typeof window.triggerLiquidTaskbarEdgeBounce === 'function') {
          window.triggerLiquidTaskbarEdgeBounce('end');
        }
      }
      return;
    }

    if (typeof window.triggerHapticFeedback === 'function') {
      window.triggerHapticFeedback('tab');
    }

    activeViewMode = mode;
    activeFilter = nextFilter;
    if (mode === 'board' && nextFilter === 'all') {
      activeBoardScope = 'all';
    }
    if (mode !== 'channel') {
      activeChannelSlug = null;
      try {
        if (window.location.search.includes('channel=') || /^\/c\//i.test(window.location.pathname)) {
          window.history.replaceState({}, '', '/');
        }
      } catch (e) {}
    }
    isPmChatMenuOpen = false;
    openCardMoreMenuId = null;
    shouldAnimateFeedCards = false;

    document.body.classList.remove('top-banner-hidden');
    document.body.classList.toggle('pm-fullscreen-open', mode === 'messages');

    // Instantly glide top slider pill & bottom liquid glass pill on Frame 0 before DOM update
    if (typeof window.syncTopSliderPill === 'function') {
      window.syncTopSliderPill(0, false);
    }
    if (typeof window.syncLiquidGlassNavPill === 'function') {
      window.syncLiquidGlassNavPill(0, false);
    }

    toggleSidePanel(false);
    renderAll();

    if (isSwitchingScreen) {
      triggerScreenSwipeAnimation(swipeDir, mode === 'messages');
    }
    if (mode !== 'messages' && window.scrollY > 80) {
      window.scrollTo(0, 0);
    }
  };

  window.openNewsColumn = function () {
    const prevSlot = getScreenSlotIndex(activeViewMode, activeFilter);
    const nextSlot = getScreenSlotIndex('board', 'news');
    const swipeDir = nextSlot >= prevSlot ? 'right' : 'left';
    const isSwitchingToNews = !(activeViewMode === 'board' && activeFilter === 'news');

    if (!isSwitchingToNews) {
      // Already on news column
      return;
    }

    if (typeof window.triggerHapticFeedback === 'function') {
      window.triggerHapticFeedback('tab');
    }

    activeViewMode = 'board';
    activeFilter = 'news';
    if (!activeNewsSector || activeNewsSector === 'hotties' || !isHottiesAgeVerified()) {
      activeNewsSector = 'all_news';
    }
    isPmChatMenuOpen = false;
    openCardMoreMenuId = null;
    shouldAnimateFeedCards = false;

    document.body.classList.remove('top-banner-hidden', 'pm-fullscreen-open');

    // Instantly glide top slider pill & bottom liquid glass pill on Frame 0 before DOM update
    if (typeof window.syncTopSliderPill === 'function') {
      window.syncTopSliderPill(0, false);
    }
    if (typeof window.syncLiquidGlassNavPill === 'function') {
      window.syncLiquidGlassNavPill(0, false);
    }

    toggleSidePanel(false);
    renderAll();
    triggerScreenSwipeAnimation(swipeDir, false);

    if (window.scrollY > 80) {
      window.scrollTo(0, 0);
    }

    // Refresh when not yet synced this visit, empty, or cached news is older than 3 minutes (zero idle timers / zero Firebase load)
    const isNewsCacheStale = !aiNewsLastUpdated || (Date.now() - aiNewsLastUpdated > 3 * 60 * 1000);
    if (!hasSyncedNewsOnThisVisit || !aiTechNewsItems || aiTechNewsItems.length === 0 || isNewsCacheStale) {
      setTimeout(() => {
        fetchAndSyncAiTechNews(false);
      }, 120);
    }
  };

  window.openPaperMessagesWithUser = function (targetUsernameLower, targetDisplayName) {
    if (!currentUser) {
      showToast('Please sign in with your unique username to use Paper Messages!');
      openAuthModal('login');
      return;
    }
    const cleanLower = String(targetUsernameLower || targetDisplayName || '').trim().toLowerCase().replace(/^@/, '');
    if (!cleanLower) return;
    if (cleanLower === currentUser.usernameLower) {
      showToast('That is your own username!');
      return;
    }
    if (!usersDirectory[cleanLower]) {
      usersDirectory[cleanLower] = {
        username: targetDisplayName || cleanLower,
        usernameLower: cleanLower,
        avatar: '',
        bio: ''
      };
    }
    activeChatPeerLower = cleanLower;
    activeViewMode = 'messages';
    isPmChatMenuOpen = false;
    window.__pmForceScrollBottom = true;
    document.body.classList.add('pm-fullscreen-open');
    const shell = document.getElementById('paperMessagesShell');
    shell?.classList.add('mobile-chat-open');
    toggleSidePanel(false);
    renderAll();
    triggerScreenSwipeAnimation('right', true);
    setTimeout(() => {
      const area = document.getElementById('pmMessagesScrollArea');
      if (area) area.scrollTop = area.scrollHeight;
    }, 50);
  };

  // ── HAPTIC FEEDBACK CONTROLLER (WEB VIBRATION API) ───────────────────────
  window.triggerHapticFeedback = function (type = 'light') {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        let pattern;
        switch (type) {
          case 'boundary':
          case 'edge-bounce':
            // Dynamic spring rebound double-buzz for navigation stack ends
            pattern = [18, 35, 14];
            break;
          case 'swipe':
            // Crisp tactile notch tick for horizontal screen navigation switch
            pattern = [14];
            break;
          case 'tab':
          case 'light':
            // Subtle, crisp micro-haptic tick for taskbar dock interactions
            pattern = [10];
            break;
          case 'heavy':
            pattern = [24];
            break;
          default:
            pattern = Array.isArray(type) ? type : [10];
        }
        navigator.vibrate(pattern);
      }
    } catch (e) {
      // Graceful fallback when vibration is disabled or not permitted
    }
  };

  // ── LIQUID GLASS DOCK & SLIDABLE PILL CONTROLLER (CACHED GEOMETRY — ZERO REFLOW) ──
  taskbarEdgeBounceTimer = null;
  bottomNavMetricsCache = null;
  topPillMetricsCache = null;

  window.invalidateNavPillMetrics = function () {
    bottomNavMetricsCache = null;
    topPillMetricsCache = null;
  };

  function getBottomNavMetrics(forceMeasure = false) {
    if (bottomNavMetricsCache && !forceMeasure) return bottomNavMetricsCache;
    const nav = document.getElementById('appBottomNav');
    if (!nav) return null;
    const boardBtn = document.getElementById('appNavBoard');
    const newsBtn = document.getElementById('appNavNews');
    const repliesBtn = document.getElementById('appNavReplies');
    const messagesBtn = document.getElementById('appNavMessages');
    if (!boardBtn || boardBtn.offsetWidth === 0) return null;

    bottomNavMetricsCache = {
      board: { left: boardBtn.offsetLeft, width: boardBtn.offsetWidth },
      news: newsBtn ? { left: newsBtn.offsetLeft, width: newsBtn.offsetWidth } : { left: 0, width: 68 },
      replies: repliesBtn ? { left: repliesBtn.offsetLeft, width: repliesBtn.offsetWidth } : { left: 0, width: 68 },
      messages: messagesBtn ? { left: messagesBtn.offsetLeft, width: messagesBtn.offsetWidth } : { left: 0, width: 68 }
    };
    return bottomNavMetricsCache;
  }

  function getTopPillMetrics(forceMeasure = false) {
    const switcher = document.getElementById('quickColumnSwitcher');
    if (!switcher || switcher.style.display === 'none') return null;
    const allBtn = document.getElementById('quickSwitchAll');
    const newsBtn = document.getElementById('quickSwitchNews');
    if (!allBtn || !newsBtn) return null;

    const sig = `${allBtn.textContent?.length || 0}:${newsBtn.textContent?.length || 0}`;
    if (topPillMetricsCache && !forceMeasure && topPillMetricsCache.sig === sig && topPillMetricsCache.all.width > 0) {
      return topPillMetricsCache;
    }

    const allW = allBtn.offsetWidth;
    const newsW = newsBtn.offsetWidth;
    if (allW === 0 || newsW === 0) return null;

    topPillMetricsCache = {
      sig,
      all: { left: allBtn.offsetLeft, width: allW },
      news: { left: newsBtn.offsetLeft, width: newsW }
    };
    return topPillMetricsCache;
  }

  window.triggerLiquidTaskbarEdgeBounce = function (edgeDirection = 'start') {
    if (typeof window.triggerHapticFeedback === 'function') {
      window.triggerHapticFeedback('boundary');
    }

    const nav = document.getElementById('appBottomNav');
    const pill = document.getElementById('liquidNavPill');
    if (!nav) return;

    // Reset manual dragging inline transform
    nav.style.transition = '';
    nav.style.transform = '';

    const dirClass = edgeDirection === 'start' ? 'taskbar-spring-edge-start' : 'taskbar-spring-edge-end';
    const pillClass = edgeDirection === 'start' ? 'pill-spring-edge-start' : 'pill-spring-edge-end';

    nav.classList.remove('taskbar-spring-edge-start', 'taskbar-spring-edge-end');
    if (pill) {
      const metrics = getBottomNavMetrics(false);
      const tabKey = activeViewMode === 'messages' ? 'messages' : (activeViewMode === 'replies' ? 'replies' : ((activeViewMode === 'board' && activeFilter === 'news') ? 'news' : 'board'));
      const m = metrics && metrics[tabKey];
      if (m) {
        pill.style.setProperty('--pill-x', `${m.left}px`);
      }
      pill.classList.remove('pill-spring-edge-start', 'pill-spring-edge-end');
    }

    void nav.offsetWidth;
    nav.classList.add(dirClass);
    if (pill) {
      pill.classList.add(pillClass);
    }

    clearTimeout(taskbarEdgeBounceTimer);
    taskbarEdgeBounceTimer = setTimeout(() => {
      nav.classList.remove('taskbar-spring-edge-start', 'taskbar-spring-edge-end');
      if (pill) {
        pill.classList.remove('pill-spring-edge-start', 'pill-spring-edge-end');
        if (typeof window.syncLiquidGlassNavPill === 'function') {
          window.syncLiquidGlassNavPill(0, false);
        }
      }
    }, 640);
  };

  window.syncLiquidGlassNavPill = function (offsetFraction = 0, isDragging = false, forceMeasure = false) {
    const nav = document.getElementById('appBottomNav');
    const pill = document.getElementById('liquidNavPill');
    if (!nav || !pill) return;

    const isNewsActive = (activeViewMode === 'board' && activeFilter === 'news');
    const isBoardActive = (activeViewMode === 'board' && activeFilter !== 'news') || activeViewMode === 'channels' || activeViewMode === 'channel' || activeViewMode === 'my-flows' || activeViewMode === 'starred' || activeViewMode === 'reports';
    const isRepliesActive = activeViewMode === 'replies';
    const isMessagesActive = activeViewMode === 'messages';

    // Immediately sync active classes on bottom nav items so Frame 0 reflects the new tab
    document.getElementById('appNavBoard')?.classList.toggle('active', isBoardActive);
    document.getElementById('appNavNews')?.classList.toggle('active', isNewsActive);
    document.getElementById('appNavReplies')?.classList.toggle('active', isRepliesActive);
    document.getElementById('appNavMessages')?.classList.toggle('active', isMessagesActive);

    const tabType = isMessagesActive ? 'messages' : (isRepliesActive ? 'replies' : (isNewsActive ? 'news' : 'board'));
    const nextClass = `liquid-glass-pill tab-${tabType}${isDragging ? ' dragging' : ''}`;
    if (pill.className !== nextClass) {
      pill.className = nextClass;
    }

    const metrics = getBottomNavMetrics(forceMeasure);
    if (!metrics || !metrics[tabType] || metrics[tabType].width === 0) {
      return;
    }

    const { left: btnLeft, width: btnWidth } = metrics[tabType];

    if (isDragging && offsetFraction !== 0) {
      const shiftPx = offsetFraction * btnWidth * 0.92;
      const stretch = 1 + Math.min(0.18, Math.abs(offsetFraction) * 0.28);
      const squish = 1 - Math.min(0.08, Math.abs(offsetFraction) * 0.14);
      pill.style.transition = 'none';
      pill.style.width = `${btnWidth}px`;
      pill.style.transform = `translate3d(${(btnLeft + shiftPx).toFixed(1)}px, 0, 0) scaleX(${stretch.toFixed(3)}) scaleY(${squish.toFixed(3)})`;
    } else {
      pill.style.transition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), width 0.2s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease';
      pill.style.width = `${btnWidth}px`;
      pill.style.transform = `translate3d(${btnLeft}px, 0, 0) scale(1, 1)`;
    }
    pill.style.opacity = '1';
  };

  // ── TOP QUICK COLUMN SWITCHER HARDWARE-ACCELERATED SLIDER PILL ───────────
  window.syncTopSliderPill = function (offsetFraction = 0, isDragging = false, forceMeasure = false) {
    const switcher = document.getElementById('quickColumnSwitcher');
    const pill = document.getElementById('quickSwitchPill');
    if (!switcher || !pill) return;

    if (activeViewMode === 'board' && switcher.style.display === 'none') {
      switcher.style.display = 'flex';
    }

    const isNews = (activeViewMode === 'board' && activeFilter === 'news');
    const allBtn = document.getElementById('quickSwitchAll');
    const newsBtn = document.getElementById('quickSwitchNews');

    // Immediately sync button active text color on Frame 0 alongside the pill glide!
    if (allBtn) allBtn.classList.toggle('active', !isNews);
    if (newsBtn) newsBtn.classList.toggle('active', isNews);
    document.getElementById('btnRefreshAiNews')?.classList.toggle('visible', isNews);

    const metrics = getTopPillMetrics(forceMeasure);
    if (!metrics) return;

    const currentMetric = isNews ? metrics.news : metrics.all;
    if (!currentMetric || currentMetric.width === 0) return;

    const nextClass = `quick-switch-slider-pill ${isNews ? 'pill-news' : 'pill-all'}${isDragging ? ' dragging' : ''}`;
    if (pill.className !== nextClass) {
      pill.className = nextClass;
    }

    if (isDragging && offsetFraction !== 0 && activeViewMode === 'board') {
      const targetMetric = isNews ? metrics.all : metrics.news;
      const clampedFrac = Math.max(-1, Math.min(1, offsetFraction));
      // Only interpolate toward valid neighbor in the top switcher (All -> News when offsetFraction > 0, News -> All when offsetFraction < 0)
      if ((!isNews && clampedFrac > 0) || (isNews && clampedFrac < 0)) {
        const progress = Math.min(1, Math.abs(clampedFrac));
        const interpLeft = currentMetric.left + (targetMetric.left - currentMetric.left) * progress;
        const interpWidth = currentMetric.width + (targetMetric.width - currentMetric.width) * progress;
        pill.style.transform = `translate3d(${interpLeft.toFixed(1)}px, 0, 0)`;
        pill.style.width = `${interpWidth.toFixed(1)}px`;
        pill.style.opacity = '1';
        return;
      }
    }

    pill.style.transform = `translate3d(${currentMetric.left}px, 0, 0)`;
    pill.style.width = `${currentMetric.width}px`;
    pill.style.opacity = '1';
  };

  // Re-sync pills on viewport resize or orientation change
  window.addEventListener('resize', () => {
    window.invalidateNavPillMetrics();
    if (typeof window.syncLiquidGlassNavPill === 'function') {
      window.syncLiquidGlassNavPill(0, false, true);
    }
    if (typeof window.syncTopSliderPill === 'function') {
      window.syncTopSliderPill(0, false, true);
    }
  }, { passive: true });

  // ── LIQUID SMOOTH SWIPE GESTURES (rAF-BATCHED, ZERO REFLOW, 1:1 GPU TRACKING) ──
  (function initLiquidTouchSwipeGestures() {
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let lastTouchX = 0;
    let lastTouchY = 0;
    let isHorizontalDrag = false;
    let isGestureLocked = false;
    let dragTargetEl = null;
    let cachedViewportWidth = 390;
    let cachedStartSlot = 0;
    let cachedNavEl = null;
    let rafMoveId = 0;

    function getActiveScreenSlot() {
      if (activeViewMode === 'board') {
        return activeFilter === 'news' ? 1 : 0;
      }
      if (activeViewMode === 'replies') return 2;
      if (activeViewMode === 'messages') return 3;
      return 0;
    }

    function getScreenTargetEl() {
      return activeViewMode === 'messages'
        ? document.getElementById('paperMessagesShell')
        : document.getElementById('feed');
    }

    function flushSwipeDragFrame() {
      rafMoveId = 0;
      if (!isHorizontalDrag || !dragTargetEl) return;

      const dx = lastTouchX - touchStartX;
      const currentSlot = cachedStartSlot;
      let effectiveDx = dx;

      // Elastic rubber-band displacement at boundaries (Slot 0 going right, Slot 3 going left)
      if ((currentSlot === 0 && dx > 0) || (currentSlot === 3 && dx < 0)) {
        effectiveDx = dx * 0.22;
        if (cachedNavEl) {
          const edgeShift = (currentSlot === 0 ? 1 : -1) * Math.min(20, Math.abs(dx) * 0.15);
          const dockStretch = 1 + Math.min(0.1, Math.abs(dx) * 0.0007);
          const dockSquish = 1 - Math.min(0.05, Math.abs(dx) * 0.00035);
          cachedNavEl.style.transition = 'none';
          cachedNavEl.style.transform = `translate3d(calc(-50% + ${edgeShift.toFixed(1)}px), 0, 0) scale(${dockStretch.toFixed(3)}, ${dockSquish.toFixed(3)})`;
        }
      } else {
        // Dampen screen drag slightly so cards glide smoothly without over-pulling
        effectiveDx = dx * 0.55;
      }

      // Pure 3D translation on GPU compositor layer — NO 2D rotate() texture re-rasterization
      dragTargetEl.style.transition = 'none';
      dragTargetEl.style.transform = `translate3d(${effectiveDx.toFixed(1)}px, 0, 0)`;

      // Sync bottom liquid glass pill & top quick switcher pill using cached geometry
      const offsetFrac = -dx / (cachedViewportWidth * 0.75);
      window.syncLiquidGlassNavPill(offsetFrac, true);
      if (currentSlot === 0 || currentSlot === 1) {
        window.syncTopSliderPill(offsetFrac, true);
      }
    }

    document.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      const target = e.target;
      if (
        !target ||
        target.closest(
          'input, textarea, select, button, a, ' +
          '.compose-modal-overlay.open, .auth-modal-overlay.open, .profile-modal-overlay.open, ' +
          '.side-panel.open, .lightbox.open, .paper-messages-shell.mobile-chat-open, ' +
          '.report-reasons-list, .comment-box, .comments-list'
        )
      ) {
        isGestureLocked = true;
        return;
      }

      if (rafMoveId) {
        cancelAnimationFrame(rafMoveId);
        rafMoveId = 0;
      }

      isGestureLocked = false;
      isHorizontalDrag = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      lastTouchX = touchStartX;
      lastTouchY = touchStartY;
      touchStartTime = performance.now();
      cachedViewportWidth = window.innerWidth || 390;
      cachedStartSlot = getActiveScreenSlot();
      cachedNavEl = document.getElementById('appBottomNav');
      dragTargetEl = getScreenTargetEl();

      // Pre-warm geometry caches once on touchstart so touchmove is 100% read-free
      getBottomNavMetrics(false);
      getTopPillMetrics(false);
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (isGestureLocked || !e.touches || e.touches.length !== 1) return;
      const curX = e.touches[0].clientX;
      const curY = e.touches[0].clientY;
      const dx = curX - touchStartX;
      const dy = curY - touchStartY;

      if (!isHorizontalDrag) {
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
          isHorizontalDrag = true;
          if (dragTargetEl) {
            dragTargetEl.style.willChange = 'transform';
          }
        } else if (Math.abs(dy) > 9) {
          isGestureLocked = true;
          return;
        }
      }

      if (!isHorizontalDrag || !dragTargetEl) return;

      lastTouchX = curX;
      lastTouchY = curY;
      if (!rafMoveId) {
        rafMoveId = requestAnimationFrame(flushSwipeDragFrame);
      }
    }, { passive: true });

    document.addEventListener('touchend', (e) => {
      if (rafMoveId) {
        cancelAnimationFrame(rafMoveId);
        rafMoveId = 0;
      }

      if (isGestureLocked || !dragTargetEl) {
        isGestureLocked = false;
        isHorizontalDrag = false;
        return;
      }

      const touchEndX = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientX : lastTouchX;
      const touchEndY = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : lastTouchY;
      const dx = touchEndX - touchStartX;
      const dy = touchEndY - touchStartY;
      const elapsed = performance.now() - touchStartTime;

      const target = dragTargetEl;
      dragTargetEl = null;

      if (!isHorizontalDrag) {
        isGestureLocked = false;
        return;
      }

      isHorizontalDrag = false;

      // Fast, responsive swipe thresholds: flick (<380ms, >34px) or deliberate drag (>58px)
      const isFlick = elapsed < 380 && Math.abs(dx) > 34;
      const isDragThrough = Math.abs(dx) > 58;
      const currentSlot = cachedStartSlot;
      const isValidSwipe = (isFlick || isDragThrough) && Math.abs(dx) > Math.abs(dy) * 1.15;

      const hitStartEdge = (currentSlot === 0 && dx > 28);
      const hitEndEdge = (currentSlot === 3 && dx < -28);

      const nav = cachedNavEl || document.getElementById('appBottomNav');
      if (nav && (hitStartEdge || hitEndEdge)) {
        nav.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)';
        nav.style.transform = 'translate3d(-50%, 0, 0)';
      }

      // Check if this gesture will actually switch screens
      const willNavigate = isValidSwipe && (
        (dx < 0 && (currentSlot === 0 || (currentSlot === 1 && currentUser) || (currentSlot === 2 && currentUser))) ||
        (dx > 0 && (currentSlot === 1 || currentSlot === 2 || currentSlot === 3))
      );

      if (willNavigate) {
        // Immediately clear inline drag styles BEFORE switching views so CSS keyframe slide has zero conflict!
        target.style.transition = '';
        target.style.transform = '';
        target.style.willChange = '';
      } else {
        // Canceled drag or boundary bounce -> smoothly spring current screen back to rest
        target.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
        target.style.transform = 'translate3d(0, 0, 0)';
        setTimeout(() => {
          if (target) {
            target.style.transition = '';
            target.style.transform = '';
            target.style.willChange = '';
          }
        }, 230);
      }

      if (isValidSwipe) {
        if (dx < 0) {
          // Swipe Left -> Next Column / Tab
          if (currentSlot === 0) {
            if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
            window.openNewsColumn();
          } else if (currentSlot === 1) {
            if (currentUser) {
              if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
              window.switchViewMode('replies');
            } else {
              showToast('Please sign in to view replies to your flows!');
              openAuthModal('login');
              window.syncLiquidGlassNavPill(0, false);
              window.syncTopSliderPill(0, false);
            }
          } else if (currentSlot === 2) {
            if (currentUser) {
              if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
              window.switchViewMode('messages');
            } else {
              showToast('Please sign in to access Paper Messages!');
              openAuthModal('login');
              window.syncLiquidGlassNavPill(0, false);
              window.syncTopSliderPill(0, false);
            }
          } else {
            window.triggerLiquidTaskbarEdgeBounce('end');
          }
        } else {
          // Swipe Right -> Previous Column / Tab
          if (currentSlot === 3) {
            if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
            window.switchViewMode('replies');
          } else if (currentSlot === 2) {
            if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
            window.openNewsColumn();
          } else if (currentSlot === 1) {
            if (typeof window.triggerHapticFeedback === 'function') window.triggerHapticFeedback('swipe');
            window.switchViewMode('board', 'all');
          } else {
            window.triggerLiquidTaskbarEdgeBounce('start');
          }
        }
      } else {
        if (hitStartEdge) {
          window.triggerLiquidTaskbarEdgeBounce('start');
        } else if (hitEndEdge) {
          window.triggerLiquidTaskbarEdgeBounce('end');
        } else {
          window.syncLiquidGlassNavPill(0, false);
          window.syncTopSliderPill(0, false);
        }
      }
    }, { passive: true });

    document.addEventListener('touchcancel', () => {
      if (rafMoveId) {
        cancelAnimationFrame(rafMoveId);
        rafMoveId = 0;
      }
      if (dragTargetEl) {
        dragTargetEl.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
        dragTargetEl.style.transform = '';
        dragTargetEl = null;
      }
      const nav = cachedNavEl || document.getElementById('appBottomNav');
      if (nav) {
        nav.style.transition = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';
        nav.style.transform = 'translate3d(-50%, 0, 0)';
      }
      isHorizontalDrag = false;
      isGestureLocked = false;
      window.syncLiquidGlassNavPill(0, false);
      window.syncTopSliderPill(0, false);
    }, { passive: true });

    // Delegated direct tactile click/touchstart haptics on floating liquid glass taskbar items
    const bottomNavEl = document.getElementById('appBottomNav');
    if (bottomNavEl) {
      bottomNavEl.addEventListener('pointerdown', (e) => {
        if (e.target && e.target.closest('.app-nav-item, .app-nav-post-btn')) {
          if (typeof window.triggerHapticFeedback === 'function') {
            window.triggerHapticFeedback('light');
          }
        }
      }, { passive: true });
    }
  })();

  window.jumpToFlowFromReply = function (postId) {
    if (!postId) return;
    if (String(postId).startsWith('pm:') || String(postId).startsWith('pm_')) {
      const peer = String(postId).replace(/^pm[:_]/, '');
      openPaperMessagesWithUser(peer);
      return;
    }
    activeViewMode = 'board';
    activeFilter = 'all';
    clearSearchInput();
    openCommentsSet.add(postId);
    renderAll();
    setTimeout(() => {
      const el = document.getElementById(`card-${postId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 60);
  };

  // ── HARDWARE-COMPOSITED MODAL & SCROLL-REVEAL MOTION ENGINE ────────────────
  var modalCloseTimersRef = modalCloseTimers;

  function openModalWithMotion(backdropId) {
    const backdrop = document.getElementById(backdropId);
    if (!backdrop) return;
    if (modalCloseTimers.has(backdropId)) {
      clearTimeout(modalCloseTimers.get(backdropId));
      modalCloseTimers.delete(backdropId);
    }
    backdrop.classList.remove('closing');
    backdrop.classList.add('open');
  }

  function closeModalWithMotion(backdropId, onAfterClose) {
    const backdrop = document.getElementById(backdropId);
    if (!backdrop || (!backdrop.classList.contains('open') && !backdrop.classList.contains('closing'))) {
      if (typeof onAfterClose === 'function') onAfterClose();
      return;
    }
    if (modalCloseTimers.has(backdropId)) {
      clearTimeout(modalCloseTimers.get(backdropId));
    }
    backdrop.classList.add('closing');

    const timer = setTimeout(() => {
      backdrop.classList.remove('open', 'closing');
      modalCloseTimers.delete(backdropId);
      if (typeof onAfterClose === 'function') onAfterClose();
    }, 185);
    modalCloseTimers.set(backdropId, timer);
  }

  // IntersectionObserver for GPU CSS scroll-reveal on feed cards
  if ('IntersectionObserver' in window) {
    feedCardScrollObserver = new IntersectionObserver((entries, obs) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const el = entry.target;
          obs.unobserve(el);
          el.classList.remove('fm-card-scroll-init');
          el.classList.add('fm-card-scroll-reveal');
        }
      });
    }, { rootMargin: '0px 0px -16px 0px', threshold: 0.05 });
  }

  // ── SIDE PANEL, ABOUT MODAL, FILTER DROPDOWN & COMPOSE POPUP HANDLERS ──────
  window.toggleSidePanel = function (open) {
    const panel = document.getElementById('sidePanel');
    const backdrop = document.getElementById('sidePanelBackdrop');
    const shouldOpen = typeof open === 'boolean' ? open : !panel.classList.contains('open');
    panel.classList.toggle('open', shouldOpen);
    backdrop.classList.toggle('open', shouldOpen);
  };

  window.openAboutModal = function () {
    toggleSidePanel(false);
    openModalWithMotion('aboutModalBackdrop');
  };

  window.closeAboutModal = function () {
    closeModalWithMotion('aboutModalBackdrop');
  };

  window.handleAboutBackdropClick = function (e) {
    if (e.target.id === 'aboutModalBackdrop') {
      closeAboutModal();
    }
  };

  // ── DEVELOPER NEWS SOURCES MANAGER (@marvelist ONLY) ───────────────────────
  let cachedDeveloperSources = null;
  let pendingDeleteSourceId = null;

  function getDeveloperApiUserHeader() {
    return String(currentUser?.usernameLower || currentUser?.username || '').trim().toLowerCase();
  }

  function normalizeClientSourceUrl(rawUrl) {
    let clean = String(rawUrl || '').trim();
    if (!clean) return '';
    if (!/^https?:\/\//i.test(clean)) {
      clean = 'https://' + clean.replace(/^\/+/, '');
    }
    try {
      const u = new URL(clean);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
    } catch (e) {
      return '';
    }
  }

  async function parseApiJsonSafe(res) {
    const raw = await res.text();
    try {
      return JSON.parse(raw);
    } catch (e) {
      throw new Error(`Server returned HTTP ${res.status} (invalid JSON response)`);
    }
  }

  async function fetchDeveloperSourcesList(force = false) {
    if (cachedDeveloperSources && !force) return cachedDeveloperSources;
    try {
      const baseOrigin = getApiBaseOrigin();
      const devUser = getDeveloperApiUserHeader() || 'marvelist';
      const res = await fetch(`${baseOrigin}/api/developer/news-sources?user=${encodeURIComponent(devUser)}`, {
        cache: 'no-store',
        headers: { 'X-Developer-User': devUser }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await parseApiJsonSafe(res);
      if (data && data.ok) {
        cachedDeveloperSources = data;
        const countBadge = document.getElementById('sideCountDevSources');
        if (countBadge) {
          countBadge.textContent = String(data.customSources?.length || 0);
        }
        return data;
      }
    } catch (err) {
      console.warn('[DevSources] Error loading news sources:', err);
    }
    return cachedDeveloperSources || { defaultSources: [], customSources: [] };
  }

  function renderDeveloperSourcesUI(loading = false, data = null) {
    const body = document.getElementById('devSourcesModalBody');
    if (!body) return;

    if (loading && !data) {
      body.innerHTML = `
        <div style="text-align: center; padding: 2.5rem 1rem;">
          <div class="skeleton" style="height: 120px; border-radius: 14px; margin-bottom: 1rem;"></div>
          <div class="skeleton" style="height: 80px; border-radius: 12px; margin-bottom: 0.5rem;"></div>
          <div class="skeleton" style="height: 80px; border-radius: 12px;"></div>
        </div>
      `;
      return;
    }

    const customList = data?.customSources || [];
    const defaultList = data?.defaultSources || [];

    const categoryOptions = [
      { key: 'cinema', label: '🎬 Cinema (Hollywood & Global)' },
      { key: 'hollywood', label: '🎥 Hollywood Cinema' },
      { key: 'bollywood', label: '🍿 Bollywood Cinema' },
      { key: 'marvel', label: '⚡ Marvel & MCU' },
      { key: 'facts', label: '💡 Mind-Blowing Facts' },
      { key: 'science', label: '🔬 Science & Discovery' },
      { key: 'games', label: '🎮 Gaming & Esports' },
      { key: 'hotties', label: '🔥 Hotties & Glamour Icons' },
      { key: 'tech', label: '💻 Tech & AI' },
    ];

    const categoryColorMap = {
      cinema: '#ef4444',
      hollywood: '#f97316',
      bollywood: '#ec4899',
      marvel: '#dc2626',
      facts: '#eab308',
      science: '#10b981',
      games: '#8b5cf6',
      hotties: '#f43f5e',
      tech: '#06b6d4',
    };

    let customSourcesHTML = '';
    if (customList.length === 0) {
      customSourcesHTML = `
        <div style="text-align:center; padding: 1.5rem 1rem; border: 1.5px dashed var(--border-color, rgba(0,0,0,0.12)); border-radius: 12px; opacity: 0.8; font-size: 0.85rem;">
          📡 No custom news feeds added yet. Use the form above to add your first feed!
        </div>
      `;
    } else {
      customSourcesHTML = customList.map(src => {
        const catKey = src.categoryKey || 'tech';
        const catColor = categoryColorMap[catKey] || '#06b6d4';
        const formattedDate = src.addedAt ? new Date(src.addedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Recently';
        const isConfirming = pendingDeleteSourceId === src.id;
        return `
          <div class="dev-source-item-card">
            <div class="dev-source-info-left">
              <div class="dev-source-title-row">
                <span class="dev-source-name-text">${esc(src.name)}</span>
                <span class="dev-source-tag-pill" style="background: ${catColor}18; color: ${catColor}; border: 1px solid ${catColor}40;">
                  ${esc(catKey)}
                </span>
                ${src.defaultTopic ? `<span style="font-size: 0.7rem; opacity: 0.7;">• ${esc(src.defaultTopic)}</span>` : ''}
              </div>
              <div class="dev-source-url-text" title="${esc(src.url)}">${esc(src.url)}</div>
              <div style="font-size: 0.68rem; opacity: 0.6;">Added ${esc(formattedDate)} by @${esc(src.addedBy || 'marvelist')}</div>
            </div>
            <button type="button" class="btn-small" style="color: #ef4444; border-color: rgba(239, 68, 68, 0.45); background: ${isConfirming ? 'rgba(239, 68, 68, 0.14)' : 'transparent'}; flex-shrink: 0;" onclick="deleteDeveloperSource('${esc(src.id)}', '${esc(src.name)}')">
              ${isConfirming ? 'Confirm Remove?' : 'Remove'}
            </button>
          </div>
        `;
      }).join('');
    }

    const defaultSourcesHTML = defaultList.map(src => {
      const catKey = src.categoryKey || 'tech';
      const catColor = categoryColorMap[catKey] || '#06b6d4';
      return `
        <div class="dev-source-item-card" style="opacity: 0.85; padding: 0.6rem 0.85rem;">
          <div class="dev-source-info-left">
            <div class="dev-source-title-row">
              <span class="dev-source-name-text" style="font-size: 0.8rem;">${esc(src.name)}</span>
              <span class="dev-source-tag-pill" style="background: ${catColor}14; color: ${catColor}; font-size: 0.65rem;">
                ${esc(catKey || 'Tech & AI')}
              </span>
            </div>
            <div class="dev-source-url-text" style="font-size: 0.68rem;">${esc(src.url)}</div>
          </div>
          <span style="font-size: 0.68rem; opacity: 0.6; padding: 0.2rem 0.5rem; background: var(--bg); border-radius: 6px;">Built-in</span>
        </div>
      `;
    }).join('');

    body.innerHTML = `
      <div style="font-size: 0.85rem; line-height: 1.45; opacity: 0.9; background: rgba(245, 158, 11, 0.08); border-left: 3px solid #f59e0b; padding: 0.65rem 0.85rem; border-radius: 0 8px 8px 0;">
        ⚡ <strong>Developer Control Panel:</strong> Add live RSS/Atom feeds or website URLs to any category. Website URLs automatically discover feeds, and all active feeds sync every 15 minutes.
      </div>

      <!-- ADD NEW SOURCE FORM -->
      <form class="dev-source-form-card" onsubmit="submitNewDeveloperSource(event)" novalidate>
        <div style="font-weight: 700; font-size: 0.9rem; display: flex; align-items: center; gap: 0.4rem;">
          <span>➕ Add News Source</span>
        </div>

        <div class="dev-form-grid">
          <div class="dev-form-field">
            <label for="devSourceName">Source Name *</label>
            <input type="text" id="devSourceName" placeholder="e.g. Marvel Studios News, IGN, SpaceNews" maxlength="80" />
          </div>
          <div class="dev-form-field">
            <label for="devSourceCategory">News Category *</label>
            <select id="devSourceCategory">
              ${categoryOptions.map(opt => `<option value="${opt.key}">${opt.label}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="dev-form-field">
          <label for="devSourceUrl">RSS / Atom Feed or Website URL *</label>
          <input type="text" id="devSourceUrl" placeholder="https://example.com/feed/ or ign.com" inputmode="url" />
        </div>

        <div class="dev-form-field">
          <label for="devSourceTopic">Default Topic / Tag (Optional)</label>
          <input type="text" id="devSourceTopic" placeholder="e.g. Marvel Cinematic Universe, Indie Games, Deep Space" maxlength="60" />
        </div>

        <div id="devSourceTestFeedback" style="display: none;"></div>

        <div style="display: flex; align-items: center; justify-content: flex-end; gap: 0.65rem; margin-top: 0.25rem; flex-wrap: wrap;">
          <button type="button" class="btn-small" style="padding: 0.55rem 0.95rem; font-size: 0.78rem;" onclick="testDeveloperNewsSource()">
            🧪 Test Feed
          </button>
          <button type="submit" class="btn-post" id="btnDevSubmitSource" style="padding: 0.55rem 1.15rem; font-size: 0.8rem; background: #d97706; border-color: #b45309; color: #fff;">
            + Add Source &amp; Sync Now
          </button>
        </div>
      </form>

      <!-- ACTIVE CUSTOM SOURCES SECTION -->
      <div class="dev-sources-list-wrap">
        <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.2rem;">
          <span style="font-weight: 700; font-size: 0.88rem;">📡 Active Custom Feeds (${customList.length})</span>
          <button type="button" class="btn-small" style="font-size: 0.68rem; padding: 0.2rem 0.5rem;" onclick="openDeveloperSourcesModal()">↻ Refresh</button>
        </div>
        ${customSourcesHTML}
      </div>

      <!-- DEFAULT SYSTEM FEEDS SECTION -->
      <details style="margin-top: 0.5rem; font-size: 0.82rem; cursor: pointer;">
        <summary style="font-weight: 700; opacity: 0.8; padding: 0.4rem 0;">
          📋 View Built-in Multi-Sector Feeds (${defaultList.length})
        </summary>
        <div class="dev-sources-list-wrap" style="margin-top: 0.6rem;">
          ${defaultSourcesHTML}
        </div>
      </details>
    `;
  }

  window.openDeveloperSourcesModal = async function () {
    const devUser = getDeveloperApiUserHeader();
    if (!currentUser || !isDeveloperUser(devUser)) {
      showToast('Developer access required (@marvelist).');
      return;
    }
    pendingDeleteSourceId = null;
    toggleSidePanel(false);
    renderDeveloperSourcesUI(true);
    openModalWithMotion('developerSourcesModalBackdrop');
    const data = await fetchDeveloperSourcesList(true);
    renderDeveloperSourcesUI(false, data);
  };

  window.closeDeveloperSourcesModal = function () {
    pendingDeleteSourceId = null;
    closeModalWithMotion('developerSourcesModalBackdrop');
  };

  window.handleDeveloperSourcesBackdropClick = function (e) {
    if (e.target.id === 'developerSourcesModalBackdrop') {
      closeDeveloperSourcesModal();
    }
  };

  window.testDeveloperNewsSource = async function () {
    const rawUrl = (document.getElementById('devSourceUrl')?.value || '').trim();
    const url = normalizeClientSourceUrl(rawUrl);
    const name = (document.getElementById('devSourceName')?.value || '').trim();
    const categoryKey = (document.getElementById('devSourceCategory')?.value || 'tech').trim();
    const topic = (document.getElementById('devSourceTopic')?.value || '').trim();
    const feedbackEl = document.getElementById('devSourceTestFeedback');
    if (!feedbackEl) return;

    if (!url) {
      feedbackEl.style.display = 'block';
      feedbackEl.innerHTML = `<div class="dev-test-box dev-test-error">⚠️ Please enter a valid feed or website URL (e.g. https://example.com/feed/).</div>`;
      return;
    }

    feedbackEl.style.display = 'block';
    feedbackEl.innerHTML = `<div class="dev-test-box dev-test-loading">⏳ Fetching and testing source…</div>`;

    try {
      const baseOrigin = getApiBaseOrigin();
      const devUser = getDeveloperApiUserHeader();
      const res = await fetch(`${baseOrigin}/api/developer/news-sources/test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Developer-User': devUser
        },
        body: JSON.stringify({
          usernameLower: devUser,
          url,
          name: name || 'Test Source',
          categoryKey,
          defaultTopic: topic,
        }),
      });
      const data = await parseApiJsonSafe(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Feed test failed');
      }
      const discoveredNote = data.discoveredFeedUrl
        ? `<div style="font-size:0.74rem; margin-top:0.25rem; opacity:0.9;">🔗 Auto-discovered feed: <code>${esc(data.discoveredFeedUrl)}</code></div>`
        : '';
      if (data.count === 0) {
        feedbackEl.innerHTML = `
          <div class="dev-test-box dev-test-warn">
            <strong>⚠️ Connected, but 0 recent stories found.</strong>${discoveredNote}
            <div style="font-size:0.75rem; margin-top:0.25rem;">Try pasting the direct RSS/Atom feed URL if the site blocks automated HTML scraping.</div>
          </div>
        `;
        return;
      }
      const sampleTitles = (data.sampleItems || []).map(it => `• "${esc(it.title)}"`).join('<br>');
      feedbackEl.innerHTML = `
        <div class="dev-test-box dev-test-success">
          <strong>✅ Feed Active &amp; Valid!</strong> Found <strong>${data.count}</strong> recent stories.${discoveredNote}<br>
          <span style="font-size:0.75rem; opacity:0.85;">Preview stories:</span><br>
          <div style="margin-top:0.35rem; font-size:0.75rem; line-height:1.4;">${sampleTitles}</div>
        </div>
      `;
    } catch (err) {
      feedbackEl.innerHTML = `<div class="dev-test-box dev-test-error">❌ Error testing feed: ${esc(err.message)}</div>`;
    }
  };

  window.submitNewDeveloperSource = async function (e) {
    if (e) e.preventDefault();
    const nameInput = document.getElementById('devSourceName');
    const urlInput = document.getElementById('devSourceUrl');
    const categorySelect = document.getElementById('devSourceCategory');
    const topicInput = document.getElementById('devSourceTopic');
    const feedbackEl = document.getElementById('devSourceTestFeedback');
    const submitBtn = document.getElementById('btnDevSubmitSource');

    const name = (nameInput?.value || '').trim();
    const rawUrl = (urlInput?.value || '').trim();
    const url = normalizeClientSourceUrl(rawUrl);
    const categoryKey = (categorySelect?.value || 'tech').trim();
    const defaultTopic = (topicInput?.value || '').trim();

    if (!name) {
      if (feedbackEl) {
        feedbackEl.style.display = 'block';
        feedbackEl.innerHTML = `<div class="dev-test-box dev-test-error">⚠️ Source name is required.</div>`;
      }
      nameInput?.focus();
      return;
    }
    if (!url) {
      if (feedbackEl) {
        feedbackEl.style.display = 'block';
        feedbackEl.innerHTML = `<div class="dev-test-box dev-test-error">⚠️ Valid feed or website URL is required.</div>`;
      }
      urlInput?.focus();
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Adding & Syncing…';
    }
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.innerHTML = `<div class="dev-test-box dev-test-loading">⏳ Saving source &amp; fetching latest stories…</div>`;
    }

    try {
      const baseOrigin = getApiBaseOrigin();
      const devUser = getDeveloperApiUserHeader();
      const res = await fetch(`${baseOrigin}/api/developer/news-sources`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Developer-User': devUser
        },
        body: JSON.stringify({
          usernameLower: devUser,
          name,
          url,
          categoryKey,
          defaultTopic,
        }),
      });
      const data = await parseApiJsonSafe(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to add source');
      }

      const fetchedCount = Number(data.fetchedCount || 0);
      showToast(
        fetchedCount > 0
          ? `✅ Added "${name}" with ${fetchedCount} live stories!`
          : `✅ Source "${name}" saved!`
      );

      const savedBannerHtml = data.warning
        ? `<div class="dev-test-box dev-test-warn">✅ Saved "${esc(name)}" to <strong>${esc(categoryKey)}</strong>.<br><span style="font-size:0.75rem;">⚠️ ${esc(data.warning)}</span></div>`
        : `<div class="dev-test-box dev-test-success">✅ Added "${esc(name)}" to <strong>${esc(categoryKey)}</strong> (${fetchedCount} live stories synced immediately)!${data.discoveredFeedUrl ? `<br><span style="font-size:0.74rem;">🔗 Resolved feed: <code>${esc(data.discoveredFeedUrl)}</code></span>` : ''}</div>`;

      cachedDeveloperSources = {
        ...(cachedDeveloperSources || {}),
        ok: true,
        defaultSources: cachedDeveloperSources?.defaultSources || [],
        customSources: data.customSources || []
      };

      const fresh = await fetchDeveloperSourcesList(true);
      renderDeveloperSourcesUI(false, fresh);

      const newFeedbackEl = document.getElementById('devSourceTestFeedback');
      if (newFeedbackEl) {
        newFeedbackEl.style.display = 'block';
        newFeedbackEl.innerHTML = savedBannerHtml;
      }

      if (typeof window.fetchAndSyncAiTechNews === 'function') {
        window.fetchAndSyncAiTechNews(false);
      }
    } catch (err) {
      if (feedbackEl) {
        feedbackEl.style.display = 'block';
        feedbackEl.innerHTML = `<div class="dev-test-box dev-test-error">❌ Failed to add source: ${esc(err.message)}</div>`;
      }
    } finally {
      const currentSubmitBtn = document.getElementById('btnDevSubmitSource');
      if (currentSubmitBtn) {
        currentSubmitBtn.disabled = false;
        currentSubmitBtn.textContent = '+ Add Source & Sync Now';
      }
    }
  };

  window.deleteDeveloperSource = async function (sourceId, sourceName) {
    if (pendingDeleteSourceId !== sourceId) {
      pendingDeleteSourceId = sourceId;
      renderDeveloperSourcesUI(false, cachedDeveloperSources);
      return;
    }
    pendingDeleteSourceId = null;

    try {
      const baseOrigin = getApiBaseOrigin();
      const devUser = getDeveloperApiUserHeader();
      const res = await fetch(`${baseOrigin}/api/developer/news-sources/${encodeURIComponent(sourceId)}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'X-Developer-User': devUser
        },
        body: JSON.stringify({
          usernameLower: devUser,
        }),
      });
      const data = await parseApiJsonSafe(res);
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to delete source');
      }

      showToast(`Removed source "${sourceName}".`);
      const fresh = await fetchDeveloperSourcesList(true);
      renderDeveloperSourcesUI(false, fresh);
      if (typeof window.fetchAndSyncAiTechNews === 'function') {
        window.fetchAndSyncAiTechNews(true);
      }
    } catch (err) {
      showToast(`❌ Error: ${err.message}`);
    }
  };

  // ── HOTTIES 18+ MANDATORY AGE VERIFICATION GATE ────────────────────────────
  const HOTTIES_AGE_STORAGE_KEY = 'paperflow_hotties_age_verified_18';

  function isHottiesAgeVerified() {
    try {
      return localStorage.getItem(HOTTIES_AGE_STORAGE_KEY) === 'true';
    } catch (e) {
      return false;
    }
  }

  window.isHottiesAgeVerified = isHottiesAgeVerified;

  window.openHottiesAgeVerificationModal = function () {
    openModalWithMotion('hottiesAgeVerificationModalBackdrop');
  };

  window.closeHottiesAgeVerificationModal = function () {
    closeModalWithMotion('hottiesAgeVerificationModalBackdrop');
  };

  window.handleHottiesAgeBackdropClick = function (e) {
    if (e.target.id === 'hottiesAgeVerificationModalBackdrop') {
      declineHottiesAgeVerification();
    }
  };

  window.confirmHottiesAgeVerification = function () {
    try {
      localStorage.setItem(HOTTIES_AGE_STORAGE_KEY, 'true');
    } catch (e) {}
    closeHottiesAgeVerificationModal();
    activeFilter = 'news';
    activeNewsSector = 'hotties';
    shouldAnimateFeedCards = false;
    const fg = document.getElementById('filterGroup');
    if (fg) fg.classList.remove('open');
    if (!aiTechNewsItems || aiTechNewsItems.length === 0) {
      fetchAndSyncAiTechNews(false);
    }
    renderAll();
    showToast('🔞 18+ verified. You now have access to Hotties.');
  };

  window.declineHottiesAgeVerification = function () {
    closeHottiesAgeVerificationModal();
    activeFilter = 'news';
    activeNewsSector = 'all_news';
    shouldAnimateFeedCards = false;
    const fg = document.getElementById('filterGroup');
    if (fg) fg.classList.remove('open');
    renderAll();
    showToast('Age verification declined. Showing All News.');
  };

  // ── HIDE TOP BANNER ON SCROLL DOWN (HYSTERESIS + RAF TO PREVENT JITTER) ─────
  let lastScrollY = Math.max(0, window.scrollY || 0);
  let scrollDirectionAccum = 0;
  let lastHeaderToggleTs = 0;
  let scrollTicking = false;

  window.addEventListener('scroll', () => {
    if (scrollTicking) return;
    scrollTicking = true;
    window.requestAnimationFrame(() => {
      scrollTicking = false;
      if (activeViewMode === 'messages') return;

      const currentY = Math.max(0, window.scrollY || 0);
      const delta = currentY - lastScrollY;
      lastScrollY = currentY;

      // Ignore tiny subpixel/bounce deltas
      if (Math.abs(delta) < 1.5) return;

      // Reset accumulator when scroll direction reverses
      if ((delta > 0 && scrollDirectionAccum < 0) || (delta < 0 && scrollDirectionAccum > 0)) {
        scrollDirectionAccum = 0;
      }
      scrollDirectionAccum += delta;

      const now = performance.now();
      // Cooldown lock prevents rapid toggling during transition
      if (now - lastHeaderToggleTs < 280) return;

      const isHidden = document.body.classList.contains('top-banner-hidden');
      if (currentY <= 36) {
        if (isHidden) {
          document.body.classList.remove('top-banner-hidden');
          lastHeaderToggleTs = now;
          scrollDirectionAccum = 0;
        }
      } else if (!isHidden && currentY > 120 && scrollDirectionAccum > 36) {
        document.body.classList.add('top-banner-hidden');
        lastHeaderToggleTs = now;
        scrollDirectionAccum = 0;
      } else if (isHidden && scrollDirectionAccum < -32) {
        document.body.classList.remove('top-banner-hidden');
        lastHeaderToggleTs = now;
        scrollDirectionAccum = 0;
      }
    });
  }, { passive: true });

  window.openComposeModal = function (preselectChannelSlug = null) {
    if (!currentUser || !currentUser.usernameLower) {
      showToast('Please sign in to post a Flow or join a channel.');
      openAuthModal('login');
      return;
    }
    if (typeof window.triggerHapticFeedback === 'function') {
      window.triggerHapticFeedback('tab');
    }
    editingPostId = null;
    const headerTitle = document.getElementById('composeHeaderTitle');
    const submitBtn = document.getElementById('submitBtn');
    const targetSlug = preselectChannelSlug !== null
      ? preselectChannelSlug
      : (activeViewMode === 'channel' && activeChannelSlug ? activeChannelSlug : '');
    renderChannelSelectOptions(targetSlug);
    if (headerTitle) headerTitle.textContent = targetSlug ? `Post to c/${targetSlug}` : 'Post a Flow';
    if (submitBtn) submitBtn.textContent = 'Publish Flow →';
    clearImageAttachment();
    clearLinkAttachment();
    if (typeof clearPollAttachment === 'function') clearPollAttachment();
    restoreComposeDraftIfPresent();
    openModalWithMotion('composeModalBackdrop');
    document.getElementById('fabPostBtn')?.classList.add('modal-open');
    if ('Notification' in window && Notification.permission === 'default') {
      requestBrowserNotificationPermission(true);
    }
  };

  window.openEditFlowModal = function (postId) {
    const post = allPosts.find(p => p.id === postId);
    if (!post || !canCurrentUserEditPost(post)) {
      showToast('You can only edit flows that you posted.');
      return;
    }

    editingPostId = post.id;
    const headerTitle = document.getElementById('composeHeaderTitle');
    const submitBtn = document.getElementById('submitBtn');
    if (headerTitle) headerTitle.textContent = 'Edit Your Flow';
    if (submitBtn) submitBtn.textContent = 'Save Changes →';

    renderCategorySelectOptions();
    renderChannelSelectOptions(resolvePostChannelSlug(post) || '');
    const effectiveCat = getEffectivePostCategory(post);
    document.getElementById('postTitle').value = post.title || '';
    document.getElementById('postBody').value = post.hasEmptyBody ? '' : (post.body || '');
    const selectEl = document.getElementById('postTag');
    if (selectEl) {
      selectEl.value = effectiveCat;
    }

    // Populate existing gallery / image attachment if any
    const existingGallery = Array.isArray(postGalleriesMap[post.id]) && postGalleriesMap[post.id].length > 0
      ? postGalleriesMap[post.id]
      : (post.imageUrl ? [post.imageUrl] : []);
    if (existingGallery.length > 0) {
      draftGalleryImages = existingGallery.slice(0, 4);
      draftImageData = draftGalleryImages[0] || '';
      document.getElementById('postImageUrl').value = (draftGalleryImages.length === 1 && draftGalleryImages[0].startsWith('http')) ? draftGalleryImages[0] : '';
      showComposeImagePreview(draftGalleryImages.length === 1 ? draftGalleryImages[0] : '');
      renderComposeGalleryStrip();
      document.getElementById('imageAttachmentPanel').classList.add('open');
      document.getElementById('toggleImgBtn').classList.add('active');
    } else {
      clearImageAttachment();
    }

    // Populate existing link attachment if any
    if (post.linkUrl) {
      document.getElementById('postLinkUrl').value = post.linkUrl || '';
      document.getElementById('postLinkTitle').value = post.linkTitle || '';
      draftLinkPreview = postLinkPreviewsMap[post.id] || null;
      renderComposeLinkPreview(draftLinkPreview);
      document.getElementById('linkAttachmentPanel').classList.add('open');
      document.getElementById('toggleLinkBtn').classList.add('active');
    } else {
      clearLinkAttachment();
    }
    if (typeof clearPollAttachment === 'function') clearPollAttachment();

    openModalWithMotion('composeModalBackdrop');
    document.getElementById('fabPostBtn')?.classList.add('modal-open');
  };

  window.closeComposeModal = function () {
    editingPostId = null;
    const headerTitle = document.getElementById('composeHeaderTitle');
    const submitBtn = document.getElementById('submitBtn');
    if (headerTitle) headerTitle.textContent = 'Post a Flow';
    if (submitBtn) submitBtn.textContent = currentUser ? 'Publish Flow →' : 'Sign In to Publish →';
    closeModalWithMotion('composeModalBackdrop');
    document.getElementById('fabPostBtn')?.classList.remove('modal-open');
  };

  window.handleComposeBackdropClick = function (e) {
    if (e.target.id === 'composeModalBackdrop') {
      closeComposeModal();
    }
  };

  window.toggleFilterDropdown = function (e) {
    if (e) e.stopPropagation();
    const menu = document.getElementById('filterGroup');
    menu.classList.toggle('open');
  };

  document.addEventListener('click', (e) => {
    const wrap = document.getElementById('filterDropdownWrap');
    const menu = document.getElementById('filterGroup');
    if (wrap && menu && !wrap.contains(e.target)) {
      menu.classList.remove('open');
    }
  });

  // ── PASSWORD HASHING (SHA-256) ──────────────────────────────────────────────
  async function hashPassword(password, usernameLower) {
    const data = new TextEncoder().encode(`paperflow_salt_v1:${usernameLower}:${password}`);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // ── IMAGE COMPRESSION HELPER ────────────────────────────────────────────────
  function compressImageFile(file, maxDim = 800, quality = 0.78) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fffdf7';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.onerror = reject;
        img.src = ev.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // ── USER STORAGE IN FIRESTORE ───────────────────────────────────────────────
  function getUserDocRef(usernameLower) {
    return doc(db, "posts", sanitizeFirestoreDocId(`__user__${usernameLower}`));
  }

  async function fetchUserRecord(usernameLower) {
    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      return usersDirectory[usernameLower] || null;
    }
    try {
      const snap = await getDoc(getUserDocRef(usernameLower));
      if (snap.exists()) {
        const data = snap.data();
        usersDirectory[usernameLower] = {
          username: data.username,
          usernameLower: data.usernameLower,
          avatar: data.avatar || '',
          bio: data.bio || ''
        };
        return data;
      }
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
        return usersDirectory[usernameLower] || null;
      }
      throw e;
    }
    return null;
  }

  // ── REAL-TIME LISTENER (QUOTA-SAFE & BOUNDED) ────────────────────────────────
  function attachPostsRealtimeListener() {
    if (unsubscribePostsSnapshot) {
      try { unsubscribePostsSnapshot(); } catch (e) {}
      unsubscribePostsSnapshot = null;
    }

    const cooldownLeft = getQuotaCooldownRemainingMs();
    if (cooldownLeft > 0) {
      isFirestoreQuotaExhausted = true;
      if (!allPosts || allPosts.length === 0) {
        allPosts = loadInitialCachedBoardPosts();
      }
      const boardFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news').length;
      setStatus('quota', `Offline Cache — ${boardFlowsCount} flows loaded`);
      loadServerBoardCacheFallback().catch(() => {});
      if (typeof renderAll === 'function') renderAll();
      if (!quotaCooldownRetryTimer) {
        quotaCooldownRetryTimer = setTimeout(() => {
          quotaCooldownRetryTimer = null;
          try { localStorage.removeItem(FIRESTORE_QUOTA_COOLDOWN_KEY); } catch (e) {}
          isFirestoreQuotaExhausted = false;
          attachPostsRealtimeListener();
        }, Math.min(Math.max(cooldownLeft, 60000), 15 * 60 * 1000));
      }
      return;
    }

    const q = query(postsCol, orderBy("ts", "desc"), limit(500));

    if (firestoreConnectWatchdog) {
      clearTimeout(firestoreConnectWatchdog);
      firestoreConnectWatchdog = null;
    }
    let receivedSnapshotForListener = false;
    firestoreConnectWatchdog = setTimeout(() => {
      firestoreConnectWatchdog = null;
      if (receivedSnapshotForListener) return;
      if (!allPosts || allPosts.length === 0) {
        allPosts = loadInitialCachedBoardPosts();
      }
      const boardFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news').length;
      if (boardFlowsCount > 0) {
        setStatus('live', `Live — ${boardFlowsCount} flow${boardFlowsCount !== 1 ? 's' : ''} loaded (syncing…)`);
      } else {
        setStatus('live', 'Paper Flow — Ready (syncing…)');
      }
      loadServerBoardCacheFallback().catch(() => {});
      if (typeof renderAll === 'function') renderAll();
    }, 4500);

    unsubscribePostsSnapshot = onSnapshot(q,
    (snapshot) => {
      receivedSnapshotForListener = true;
      if (firestoreConnectWatchdog) {
        clearTimeout(firestoreConnectWatchdog);
        firestoreConnectWatchdog = null;
      }
      const nextPosts = [];
      const nextLikes = {};
      const nextStars = {};
      const nextComments = {};
      const nextPins = {};
      const nextReports = {};
      const nextMsgRequests = {};
      const nextPaperMessages = {};
      const nextAiNews = {};
      const nextChDefs = {};
      const nextChMeta = {};
      const nextChFollows = {};
      const nextUFollows = {};
      const nextVotes = {};
      const nextPollDefs = {};
      const nextPollVotes = {};
      const nextBadges = {};
      const nextBmFolders = {};
      const nextNewsPrefs = {};
      const nextPmTyping = {};
      const nextPmReceipts = {};
      const nextPmReactions = {};
      const nextPmPins = {};

      function registerUserInDirectory(uLowerRaw, displayRaw, avatarRaw, bioRaw) {
        const uLower = String(uLowerRaw || '').trim().toLowerCase();
        if (!uLower || uLower === 'anonymous' || uLower === 'reader') return;
        if (!usersDirectory[uLower]) {
          usersDirectory[uLower] = {
            username: displayRaw || uLower,
            usernameLower: uLower,
            avatar: avatarRaw || '',
            bio: bioRaw || ''
          };
        } else {
          if (avatarRaw && !usersDirectory[uLower].avatar) usersDirectory[uLower].avatar = avatarRaw;
          if (bioRaw && !usersDirectory[uLower].bio) usersDirectory[uLower].bio = bioRaw;
        }
      }

      snapshot.docs.forEach(docSnap => {
        const id = docSnap.id;
        const data = docSnap.data();

        // 1. User Record
        if (id.startsWith('__user__') || data.docType === 'user') {
          if (data.usernameLower) {
            usersDirectory[data.usernameLower] = {
              username: data.username || data.alias,
              usernameLower: data.usernameLower,
              avatar: data.avatar || '',
              bio: data.bio || ''
            };
            // Live cross-device profile sync when signed in with the same account on Website & Android APK
            if (currentUser && currentUser.usernameLower === data.usernameLower) {
              const nextAvatar = data.avatar || '';
              const nextBio = typeof data.bio === 'string' ? data.bio : '';
              const nextUsername = data.username || data.alias || currentUser.username;
              if (currentUser.avatar !== nextAvatar || currentUser.bio !== nextBio || currentUser.username !== nextUsername) {
                currentUser.avatar = nextAvatar;
                currentUser.bio = nextBio;
                currentUser.username = nextUsername;
                try { localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser)); } catch (e) {}
                renderAuthUI();
              }
            }
          }
          return;
        }

        // 2. Pin Record (Marvelist Developer Pin)
        if (id.startsWith('__pin__') || data.docType === 'pin') {
          const pId = data.postId;
          if (pId) {
            nextPins[pId] = {
              docId: id,
              pinnedAt: data.pinnedAt || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now())
            };
          }
          return;
        }

        // 3. Star Record (with optional full post archive for cross-device & offline phone storage)
        if (id.startsWith('__star__') || data.docType === 'star') {
          const pId = data.postId;
          if (pId) {
            if (!nextStars[pId]) nextStars[pId] = [];
            nextStars[pId].push({
              docId: id,
              actorKey: data.actorKey,
              alias: data.alias,
              archivedPostJson: data.archivedPostJson || null
            });
          }
          return;
        }

        // 3b. Per-User News Preference Database Record
        if (id.startsWith('__userdb__') || data.docType === 'user_news_db') {
          const uKey = String(data.usernameLower || id.replace(/^__userdb__/, '')).trim().toLowerCase();
          if (uKey && data.dbPayloadJson) {
            try {
              const parsedDb = JSON.parse(data.dbPayloadJson);
              if (parsedDb && typeof parsedDb === 'object') {
                remoteUserNewsDatabases[uKey] = parsedDb;
                if (currentUser && currentUser.usernameLower === uKey && (parsedDb.updatedAt || 0) > (userNewsDb.updatedAt || 0)) {
                  userNewsDb = parsedDb;
                  saveUserNewsDb();
                }
              }
            } catch (e) {}
          }
          return;
        }

        // 4. Like Record
        if (id.startsWith('__like__') || data.docType === 'like') {
          const pId = data.postId;
          if (pId) {
            if (!nextLikes[pId]) nextLikes[pId] = [];
            nextLikes[pId].push({
              docId: id,
              actorKey: data.actorKey,
              alias: data.alias
            });
          }
          return;
        }

        // 5. Comment Record
        if (id.startsWith('__comment__') || data.docType === 'comment') {
          const pId = data.postId;
          if (data.authorUsername) {
            registerUserInDirectory(data.authorUsername, data.author || data.alias, data.authorAvatar, data.authorBio);
          }
          if (pId) {
            if (!nextComments[pId]) nextComments[pId] = [];
            nextComments[pId].push({
              docId: id,
              id: id,
              postId: pId,
              parentCommentId: data.parentCommentId || null,
              replyToAuthor: data.replyToAuthor || null,
              author: data.author || data.alias || 'Anonymous',
              authorUsername: data.authorUsername || null,
              authorAvatar: data.authorAvatar || '',
              authorBio: data.authorBio || '',
              ownerToken: data.ownerToken || '',
              text: data.body || '',
              createdAt: data.createdAt || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now())
            });
          }
          return;
        }

        // 6. Paper Messages Request / Block Record
        if (id.startsWith('__msgreq__') || data.docType === 'msg_request') {
          const pk = data.pairKey;
          if (pk && data.fromUser && data.toUser) {
            registerUserInDirectory(data.fromUser, data.fromDisplay);
            registerUserInDirectory(data.toUser, data.toDisplay);
            nextMsgRequests[pk] = {
              docId: id,
              pairKey: pk,
              fromUser: String(data.fromUser).toLowerCase(),
              fromDisplay: data.fromDisplay || data.fromUser,
              toUser: String(data.toUser).toLowerCase(),
              toDisplay: data.toDisplay || data.toUser,
              status: data.status || 'pending',
              blockedBy: data.blockedBy ? String(data.blockedBy).toLowerCase() : null,
              encryptedNote: data.body || '',
              updatedAt: data.updatedAt || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now())
            };
            if (data.status !== 'blocked') {
              queueDecryptPaperRecord(id, data.body || '', data.fromUser, data.toUser);
            }
          }
          return;
        }

        // 7. Paper Messages Encrypted Chat Bubble Record
        if (id.startsWith('__pm__') || data.docType === 'paper_msg') {
          const pk = data.pairKey;
          if (pk && data.fromUser && data.toUser) {
            registerUserInDirectory(data.fromUser, data.fromDisplay);
            registerUserInDirectory(data.toUser, data.toDisplay);
            if (!nextPaperMessages[pk]) nextPaperMessages[pk] = [];
            const msgObj = {
              docId: id,
              pairKey: pk,
              fromUser: String(data.fromUser).toLowerCase(),
              fromDisplay: data.fromDisplay || data.fromUser,
              toUser: String(data.toUser).toLowerCase(),
              toDisplay: data.toDisplay || data.toUser,
              encryptedBody: data.body || '',
              encryptedImage: (typeof data.imageUrl === 'string' && data.imageUrl) ? data.imageUrl : '',
              isRequestNote: Boolean(data.isRequestNote),
              editedAt: Number(data.editedAt) || 0,
              createdAt: data.createdAt || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now())
            };
            nextPaperMessages[pk].push(msgObj);
            queueDecryptPaperRecord(id, data.body || '', data.fromUser, data.toUser, msgObj.encryptedImage);
          }
          return;
        }

        // 7b. Paper Messages Typing Indicator Record
        if (id.startsWith('__pmtyping__') || data.docType === 'pm_typing') {
          const pk = String(data.pairKey || '').trim();
          const u = String(data.userLower || '').trim().toLowerCase();
          if (pk && u) {
            if (!nextPmTyping[pk]) nextPmTyping[pk] = {};
            if (data.isTyping && (Number(data.updatedAt) || 0) > Date.now() - 10000) {
              nextPmTyping[pk][u] = Number(data.updatedAt) || 0;
            }
          }
          return;
        }

        // 7c. Paper Messages Read Receipt Record
        if (id.startsWith('__pmread__') || data.docType === 'pm_receipt') {
          const pk = String(data.pairKey || '').trim();
          const u = String(data.userLower || '').trim().toLowerCase();
          const lr = Number(data.lastReadAt) || 0;
          if (pk && u && lr > 0) {
            if (!nextPmReceipts[pk]) nextPmReceipts[pk] = {};
            nextPmReceipts[pk][u] = Math.max(nextPmReceipts[pk][u] || 0, lr);
          }
          return;
        }

        // 7d. Paper Messages Emoji Reaction Record
        if (id.startsWith('__pmreact__') || data.docType === 'pm_reaction') {
          const mId = String(data.msgDocId || '').trim();
          const u = String(data.userLower || '').trim().toLowerCase();
          const emoji = String(data.emoji || '').trim();
          if (mId && u && emoji) {
            if (!nextPmReactions[mId]) nextPmReactions[mId] = {};
            nextPmReactions[mId][u] = emoji;
          }
          return;
        }

        // 7e. Paper Messages Pinned Chats Record
        if (id.startsWith('__pmpins__') || data.docType === 'pm_pins') {
          const u = String(data.userLower || '').trim().toLowerCase();
          if (u && Array.isArray(data.peers)) {
            nextPmPins[u] = data.peers.map(x => String(x || '').toLowerCase()).filter(Boolean);
          }
          return;
        }

        // 8. Flow Report Record
        if (id.startsWith('__report__') || data.docType === 'report') {
          const pId = data.postId;
          if (pId) {
            if (!nextReports[pId]) nextReports[pId] = [];
            nextReports[pId].push({
              docId: id,
              postId: pId,
              actorKey: data.actorKey || '',
              reporterUsername: data.reporterUsername || data.alias || 'Reader',
              reason: data.reason || data.body || 'Reported flow',
              flowTitleSnapshot: data.flowTitleSnapshot || '',
              flowBodySnapshot: data.flowBodySnapshot || '',
              flowAuthorSnapshot: data.flowAuthorSnapshot || '',
              createdAt: data.createdAt || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now())
            });
          }
          return;
        }

        // 9. AI-Summarized Tech & AI News Record (Shown ONLY in the News Column, NEVER in All Flows)
        // Enforces 10-day retention window unless starred & saved in memory by the user
        if (id.startsWith('__ainews__') || data.docType === 'ai_news' || data.isAiNews) {
          const pubMs = Number(data.publishedAt || data.createdAt) || (data.ts?.toDate ? data.ts.toDate().getTime() : Date.now());
          const tenDaysCutoff = Date.now() - (10 * 24 * 60 * 60 * 1000);
          const starredByUser = isPostStarredByCurrentUser(id) || Boolean(starredPostsArchiveMap && starredPostsArchiveMap[id]);
          if (pubMs < tenDaysCutoff && !starredByUser) {
            return;
          }
          nextAiNews[id] = {
            id,
            ...data,
            tag: 'news',
            isAiNews: true,
            summarizedByAi: true,
            docType: 'ai_news',
            publishedAt: pubMs,
            createdAt: pubMs,
            ts: pubMs
          };
          return;
        }

        // 9b. v1.0.8 Firestore-Synced Social & Moderation Records
        if (id.startsWith('__chdef__') || data.docType === 'channel_def') {
          const slug = String(data.slug || id.replace(/^__chdef__/, '')).trim().toLowerCase();
          if (slug) {
            nextChDefs[slug] = {
              slug,
              name: data.name || slug,
              tagline: data.tagline || '',
              description: data.description || '',
              icon: data.icon || '✦',
              accent: data.accent || '#c84b2f',
              coverGradient: data.coverGradient || '',
              coverImage: data.coverImage || '',
              rules: Array.isArray(data.rules) ? data.rules : [],
              linkedNewsSectors: Array.isArray(data.linkedNewsSectors) ? data.linkedNewsSectors : [],
              creatorUsername: String(data.creatorUsername || 'marvelist').toLowerCase(),
              createdAt: Number(data.createdAt) || Date.now(),
              memberCount: Number(data.memberCount) || 1,
              postCount: Number(data.postCount) || 0,
              verified: Boolean(data.verified)
            };
          }
          return;
        }
        if (id.startsWith('__chmeta__') || data.docType === 'channel_meta') {
          const slug = String(data.slug || id.replace(/^__chmeta__/, '')).trim().toLowerCase();
          if (slug) {
            nextChMeta[slug] = {
              mods: Array.isArray(data.mods) ? data.mods.map(u => String(u).toLowerCase()) : [],
              banned: Array.isArray(data.banned) ? data.banned.map(u => String(u).toLowerCase()) : [],
              pinnedPostIds: Array.isArray(data.pinnedPostIds) ? data.pinnedPostIds : []
            };
          }
          return;
        }
        if (id.startsWith('__chfollow__') || data.docType === 'ch_follow') {
          const slug = String(data.slug || '').trim().toLowerCase();
          const ak = String(data.actorKey || '').trim();
          if (slug && ak) {
            if (!nextChFollows[slug]) nextChFollows[slug] = new Set();
            nextChFollows[slug].add(ak);
          }
          return;
        }
        if (id.startsWith('__ufollow__') || data.docType === 'user_follow') {
          const target = String(data.targetUser || '').trim().toLowerCase();
          const ak = String(data.actorKey || '').trim();
          if (target && ak) {
            if (!nextUFollows[target]) nextUFollows[target] = new Set();
            nextUFollows[target].add(ak);
          }
          return;
        }
        if (id.startsWith('__vote__') || data.docType === 'post_vote') {
          const pId = String(data.postId || '').trim();
          const ak = String(data.actorKey || '').trim();
          const dir = Number(data.direction) || 0;
          if (pId && ak && (dir === 1 || dir === -1)) {
            if (!nextVotes[pId]) nextVotes[pId] = {};
            nextVotes[pId][ak] = dir;
          }
          return;
        }
        if (id.startsWith('__polldef__') || data.docType === 'poll_def') {
          const pId = String(data.postId || id.replace(/^__polldef__/, '')).trim();
          if (pId && Array.isArray(data.options) && data.options.length >= 2) {
            nextPollDefs[pId] = {
              question: data.question || '',
              expiresAt: data.expiresAt || null,
              options: data.options
            };
          }
          return;
        }
        if (id.startsWith('__pollvote__') || data.docType === 'poll_vote') {
          const pId = String(data.postId || '').trim();
          const ak = String(data.actorKey || '').trim();
          const optId = String(data.optionId || '').trim();
          if (pId && ak && optId) {
            if (!nextPollVotes[pId]) nextPollVotes[pId] = {};
            nextPollVotes[pId][ak] = optId;
          }
          return;
        }
        if (id.startsWith('__badge__') || data.docType === 'user_badge') {
          const u = String(data.usernameLower || id.replace(/^__badge__/, '')).trim().toLowerCase();
          if (u && data.verified) nextBadges[u] = true;
          return;
        }
        if (id.startsWith('__bmfolders__') || data.docType === 'bm_folders') {
          const u = String(data.usernameLower || id.replace(/^__bmfolders__/, '')).trim().toLowerCase();
          if (u) {
            try {
              nextBmFolders[u] = {
                folders: JSON.parse(data.foldersJson || '["Read Later"]'),
                map: JSON.parse(data.mapJson || '{}'),
                updatedAt: Number(data.updatedAt) || 0
              };
            } catch (e) {}
          }
          return;
        }
        if (id.startsWith('__newsprefs__') || data.docType === 'news_prefs') {
          const u = String(data.usernameLower || id.replace(/^__newsprefs__/, '')).trim().toLowerCase();
          if (u && Array.isArray(data.hiddenCats)) {
            nextNewsPrefs[u] = { hiddenCats: data.hiddenCats, updatedAt: Number(data.updatedAt) || 0 };
          }
          return;
        }

        // 10. Standard Flow Post
        nextPosts.push({ id, ...data });
        if (data.authorUsername) {
          registerUserInDirectory(data.authorUsername, data.alias || data.authorUsername, data.authorAvatar, data.authorBio);
        } else if (data.alias && data.alias.toLowerCase() !== 'anonymous') {
          registerUserInDirectory(data.alias.toLowerCase(), data.alias, data.authorAvatar, data.authorBio);
        }
      });

      Object.keys(nextComments).forEach(pId => {
        nextComments[pId].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      });

      Object.keys(nextPaperMessages).forEach(pk => {
        nextPaperMessages[pk].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      });

      // Detect newly added replies to currentUser's flows for Mobile & Laptop Notifications
      const newlyArrivedRepliesForMe = [];
      Object.values(nextComments).forEach(commentList => {
        commentList.forEach(c => {
          if (!seenReplyIdsSet.has(c.docId)) {
            seenReplyIdsSet.add(c.docId);
            if (hasInitialSnapshotLoaded && currentUser) {
              const targetPost = nextPosts.find(p => p.id === c.postId);
              if (targetPost && isPostAuthoredByUser(targetPost, currentUser)) {
                newlyArrivedRepliesForMe.push({ comment: c, post: targetPost });
              }
            }
          }
        });
      });

      // Also detect newly arrived Paper Messages for currentUser
      const newlyArrivedPMsForMe = [];
      Object.values(nextPaperMessages).forEach(msgList => {
        msgList.forEach(m => {
          if (!seenReplyIdsSet.has(m.docId)) {
            seenReplyIdsSet.add(m.docId);
            if (hasInitialSnapshotLoaded && currentUser && m.toUser === currentUser.usernameLower && m.fromUser !== currentUser.usernameLower) {
              newlyArrivedPMsForMe.push(m);
            }
          }
        });
      });

      // Detect newly arrived Message Requests for currentUser
      const newlyArrivedReqsForMe = [];
      Object.values(nextMsgRequests).forEach(req => {
        if (!seenReplyIdsSet.has(req.docId)) {
          seenReplyIdsSet.add(req.docId);
          if (hasInitialSnapshotLoaded && currentUser && req.toUser === currentUser.usernameLower && req.fromUser !== currentUser.usernameLower && req.status === 'pending') {
            newlyArrivedReqsForMe.push(req);
          }
        }
      });

      // Detect newly arrived Developer Flows for instant notifications
      const newlyArrivedDevFlows = [];
      nextPosts.forEach(p => {
        const devKey = `dev_${p.id}`;
        if (!seenReplyIdsSet.has(devKey)) {
          seenReplyIdsSet.add(devKey);
          if (hasInitialSnapshotLoaded) {
            const authorIsDev = isDeveloperUser(p.authorUsername || p.alias);
            if (authorIsDev) {
              newlyArrivedDevFlows.push(p);
            }
          }
        }
      });

      if (!hasInitialSnapshotLoaded) {
        hasInitialSnapshotLoaded = true;
        saveSeenReplyIdsSet();
        // Check if opened via notification URL ?flow= or ?post=
        const urlParams = new URLSearchParams(window.location.search);
        const targetFlowId = urlParams.get('flow') || urlParams.get('post');
        if (targetFlowId) {
          setTimeout(() => jumpToFlowFromReply(targetFlowId), 200);
        }
      } else {
        if (newlyArrivedRepliesForMe.length > 0 || newlyArrivedPMsForMe.length > 0 || newlyArrivedReqsForMe.length > 0 || newlyArrivedDevFlows.length > 0) {
          saveSeenReplyIdsSet();
        }
        newlyArrivedRepliesForMe.forEach(({ comment, post }) => {
          const replier = comment.authorUsername ? `@${comment.author}` : (comment.author || 'Someone');
          const flowLabel = post.title
            ? `"${post.title.slice(0, 42)}"`
            : (post.hasEmptyBody ? 'your media flow' : `"${(post.body || '').slice(0, 42)}…"`);
          sendSystemAndInAppReplyNotification({
            title: `${replier} replied to ${flowLabel}`,
            body: comment.text || 'New reply on your flow',
            postId: post.id
          });
        });

        newlyArrivedDevFlows.forEach(post => {
          sendSystemAndInAppReplyNotification({
            title: `⚡ Developer Update: ${post.title || 'New Developer Flow'}`,
            body: (post.body || 'The developer shared a new flow on Paper Flow. Tap to read.').slice(0, 130),
            postId: post.id
          });
        });

        newlyArrivedPMsForMe.forEach(async (m) => {
          let plain = decryptedTextCache[m.docId];
          if (!plain || plain.startsWith('🔒')) {
            try {
              plain = await decryptPaperMessage(m.encryptedBody || '', m.fromUser, m.toUser);
              if (plain) decryptedTextCache[m.docId] = plain;
            } catch (e) {}
          }
          const preview = (plain && !plain.startsWith('🔒')) ? plain.slice(0, 90) : 'Sent you a secure message';
          const sender = m.fromDisplay ? `@${m.fromDisplay}` : `@${m.fromUser}`;
          sendSystemAndInAppReplyNotification({
            title: `💬 Message from ${sender}`,
            body: preview,
            postId: `pm:${m.fromUser}`
          });
          if (activeViewMode === 'messages' && activeChatPeerLower === m.fromUser) {
            window.__pmForceScrollBottom = true;
            renderPaperMessagesUI();
          }
        });

        newlyArrivedReqsForMe.forEach(async (req) => {
          let plainNote = decryptedTextCache[req.docId];
          if (!plainNote || plainNote.startsWith('🔒')) {
            try {
              plainNote = await decryptPaperMessage(req.encryptedNote || '', req.fromUser, req.toUser);
              if (plainNote) decryptedTextCache[req.docId] = plainNote;
            } catch (e) {}
          }
          const preview = (plainNote && !plainNote.startsWith('🔒')) ? `"${plainNote.slice(0, 80)}"` : 'Sent you a message request on Paper Messages';
          const sender = req.fromDisplay ? `@${req.fromDisplay}` : `@${req.fromUser}`;
          sendSystemAndInAppReplyNotification({
            title: `📩 Message Request from ${sender}`,
            body: preview,
            postId: `pm:${req.fromUser}`
          });
        });
      }

      // Exclude any flow with more than 3 reports in memory (do not trigger write bursts inside onSnapshot)
      const survivingPosts = [];
      nextPosts.forEach(p => {
        const postReports = nextReports[p.id] || [];
        if (postReports.length > 3) {
          autoRemovedPostIds.add(p.id);
        } else {
          survivingPosts.push(p);
        }
      });

      // Merge live Firestore snapshot with historical board posts (respecting user deletions)
      const livePostsMap = new Map();
      HISTORICAL_BOARD_POSTS.forEach(p => {
        if (p && p.id && !deletedPostIdsSet.has(p.id)) livePostsMap.set(p.id, p);
      });
      survivingPosts.forEach(p => {
        if (p && p.id && !deletedPostIdsSet.has(p.id)) livePostsMap.set(p.id, p);
      });
      (allPosts || []).forEach(p => {
        if (p && p.id && (p.isLocal || p.channelSlug) && !deletedPostIdsSet.has(p.id) && !livePostsMap.has(p.id)) {
          livePostsMap.set(p.id, p);
        }
      });
      allPosts = Array.from(livePostsMap.values());
      saveCachedBoardPosts(allPosts);
      isFirestoreQuotaExhausted = false;
      try { localStorage.removeItem(FIRESTORE_QUOTA_COOLDOWN_KEY); } catch (e) {}
      firestoreAiNewsMap = nextAiNews;
      likesByPost = nextLikes;
      starsByPost = nextStars;
      commentsByPost = nextComments;
      pinnedPostsMap = nextPins;
      channelMetaBySlug = nextChMeta;
      verifiedUsersMap = nextBadges;
      firestoreChannelsBySlug = nextChDefs;
      firestoreChFollowsBySlug = nextChFollows;
      firestoreUserFollowsByTarget = nextUFollows;
      firestoreVotesByPost = nextVotes;
      firestorePollDefsByPost = nextPollDefs;
      firestorePollVotesByPost = nextPollVotes;

      // Merge Firestore-synced channels with existing API/local channels
      const mergedChannelsMap = new Map();
      (publicChannelsList || []).forEach(c => { if (c && c.slug) mergedChannelsMap.set(c.slug, c); });
      Object.values(nextChDefs).forEach(fc => {
        const existing = mergedChannelsMap.get(fc.slug);
        mergedChannelsMap.set(fc.slug, existing ? { ...existing, ...fc, memberCount: Math.max(Number(existing.memberCount) || 0, Number(fc.memberCount) || 0, nextChFollows[fc.slug]?.size || 0) } : fc);
      });
      const socialActorKeyNow = getSocialActorKeyForChannels();
      mergedChannelsMap.forEach((ch, slug) => {
        const fsSet = nextChFollows[slug];
        if (fsSet) {
          ch.memberCount = Math.max(Number(ch.memberCount) || 0, fsSet.size);
          if (fsSet.has(socialActorKeyNow)) followedChannelsSet.add(slug);
          ch.isFollowing = followedChannelsSet.has(slug);
        }
      });
      if (mergedChannelsMap.size > 0) {
        publicChannelsList = Array.from(mergedChannelsMap.values());
        renderChannelSelectOptions();
      }
      Object.entries(nextUFollows).forEach(([target, setObj]) => {
        creatorFollowerCountsMap[target] = Math.max(Number(creatorFollowerCountsMap[target]) || 0, setObj.size);
        if (setObj.has(socialActorKeyNow)) followedUsersSet.add(target);
      });
      Object.keys(nextVotes).forEach(pId => recomputeMergedPostVote(pId));
      Object.keys(nextPollDefs).forEach(pId => recomputeMergedPoll(pId));
      // Hydrate gallery & linkPreview directly from Firestore post docs when present
      allPosts.forEach(p => {
        if (p && p.id) {
          if (Array.isArray(p.gallery) && p.gallery.length > 0 && !postGalleriesMap[p.id]) {
            postGalleriesMap[p.id] = p.gallery;
          }
          if (p.linkPreview && p.linkPreview.url && !postLinkPreviewsMap[p.id]) {
            postLinkPreviewsMap[p.id] = p.linkPreview;
          }
        }
      });
      // Sync bookmark folders & news category prefs for signed-in user
      if (currentUser && currentUser.usernameLower) {
        const uKey = currentUser.usernameLower;
        const remoteBm = nextBmFolders[uKey];
        if (remoteBm && (remoteBm.updatedAt || 0) > (bookmarkFoldersState.updatedAt || 0)) {
          bookmarkFoldersState = {
            folders: Array.isArray(remoteBm.folders) && remoteBm.folders.length ? remoteBm.folders : ['Read Later'],
            map: remoteBm.map && typeof remoteBm.map === 'object' ? remoteBm.map : {},
            updatedAt: remoteBm.updatedAt || 0
          };
          saveBookmarkFoldersState(false);
        }
        const remoteNp = nextNewsPrefs[uKey];
        if (remoteNp && Array.isArray(remoteNp.hiddenCats)) {
          hiddenNewsCategoriesSet = new Set(remoteNp.hiddenCats.map(x => String(x || '').toLowerCase()));
          saveHiddenNewsCategories(false);
        }
      }
      saveLocalChannelsState();
      reportsByPost = nextReports;
      msgRequestsByPair = nextMsgRequests;
      paperMessagesByPair = nextPaperMessages;
      pmTypingByPair = nextPmTyping;
      pmReceiptsByPair = nextPmReceipts;
      pmReactionsByMsg = nextPmReactions;
      if (currentUser && currentUser.usernameLower && nextPmPins[currentUser.usernameLower]) {
        pmPinnedPeersSet = new Set(nextPmPins[currentUser.usernameLower]);
        try { localStorage.setItem('paperflow_pm_pins_v1', JSON.stringify(Array.from(pmPinnedPeersSet))); } catch (_) {}
      }
      if (activeViewMode === 'messages' && activeChatPeerLower && currentUser) {
        renderPaperMessagesUI();
      }

      // Sync starred flows across website, phone storage archive, and Android APK without wiping phone storage
      const myActorKey = getCurrentActorKey();
      const legacyActorKey = currentUser ? `user:${currentUser.usernameLower}` : myActorKey;
      let archiveUpdated = false;
      Object.keys(nextStars).forEach(pId => {
        const matchEntry = (nextStars[pId] || []).find(s => s.actorKey === myActorKey || s.actorKey === legacyActorKey);
        if (matchEntry) {
          localStarredSet.add(pId);
          if (matchEntry.archivedPostJson && !starredPostsArchiveMap[pId]) {
            try {
              const parsedPost = JSON.parse(matchEntry.archivedPostJson);
              if (parsedPost && parsedPost.id) {
                starredPostsArchiveMap[pId] = parsedPost;
                archiveUpdated = true;
              }
            } catch (e) {}
          }
        }
      });
      Object.keys(starredPostsArchiveMap || {}).forEach(pId => {
        localStarredSet.add(pId);
      });
      if (archiveUpdated) saveStarredPostsArchiveMap();
      saveLocalStarredSet();

      const boardFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news').length;
      setStatus('live', `Live — ${boardFlowsCount} flow${boardFlowsCount !== 1 ? 's' : ''} on the board`);
      renderAll();
    },
    (err) => {
      receivedSnapshotForListener = true;
      if (firestoreConnectWatchdog) {
        clearTimeout(firestoreConnectWatchdog);
        firestoreConnectWatchdog = null;
      }
      const isQuota = isQuotaError(err);

      if (isQuota) {
        // Immediately unsubscribe so Firestore SDK stops retrying with maximum backoff delay
        markFirestoreQuotaExhausted();
      } else {
        console.warn('Firestore snapshot status update:', err);
      }

      // Safeguard: Ensure cached / seed flows are active so the board is always loaded
      if (!allPosts || allPosts.length === 0) {
        allPosts = loadInitialCachedBoardPosts();
      }

      const boardFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news').length;

      if (isQuota) {
        setStatus('quota', `Offline Cache — ${boardFlowsCount} flows loaded`);
      } else if (boardFlowsCount > 0) {
        setStatus('live', `Live — ${boardFlowsCount} flow${boardFlowsCount !== 1 ? 's' : ''} on the board (cached)`);
      } else {
        setStatus('live', 'Paper Flow — Ready (Local mode)');
      }
      renderAll();
    }
  );
  }
  attachPostsRealtimeListener();

  // ── DEVELOPER PIN / UNPIN FLOW (MARVELIST ONLY) ─────────────────────────────
  function isPostPinned(postId) {
    return Boolean(pinnedPostsMap[postId]);
  }

  window.togglePinPost = async function (postId) {
    if (!currentUser || !isDeveloperUser(currentUser.usernameLower)) {
      showToast('Only @Marvelist (Developer) can pin or unpin flows.');
      return;
    }

    const pinDocId = `__pin__${postId}`;
    const existingPin = pinnedPostsMap[postId];

    try {
      if (existingPin) {
        await deleteDoc(doc(db, "posts", existingPin.docId || pinDocId));
        showToast('Flow unpinned.');
      } else {
        await setDoc(doc(db, "posts", pinDocId), {
          title: null,
          body: 'pinned',
          tag: 'other',
          alias: 'Marvelist',
          ts: serverTimestamp(),
          docType: 'pin',
          postId,
          pinnedBy: currentUser.usernameLower,
          pinnedAt: Date.now()
        });
        showToast('Flow pinned to the top for everyone! 📌');
      }
    } catch (e) {
      console.error(e);
      showToast('Could not update pin status.');
    }
  };

  // ── AUTHENTICATION & EDIT PROFILE MODAL LOGIC ───────────────────────────────
  window.openAuthModal = function (mode = 'login') {
    authMode = mode;
    const backdrop = document.getElementById('authModalBackdrop');
    const tabs = document.getElementById('authModalTabs');
    const title = document.getElementById('authModalTitle');
    const note = document.getElementById('authModalNote');
    const userWrap = document.getElementById('fieldUsernameWrap');
    const passWrap = document.getElementById('fieldPasswordWrap');
    const avatarWrap = document.getElementById('fieldAvatarWrap');
    const bioWrap = document.getElementById('fieldBioWrap');
    const bioInput = document.getElementById('authUserBio');
    const submitBtn = document.getElementById('authSubmitBtn');
    const errEl = document.getElementById('authModalError');

    errEl.classList.remove('show');
    errEl.textContent = '';

    if (mode === 'profile' && currentUser) {
      tabs.style.display = 'none';
      title.textContent = `Edit Profile — @${currentUser.username}`;
      note.textContent = 'Update your profile picture or About section below. Your unique username is permanent.';
      userWrap.style.display = 'none';
      passWrap.style.display = 'none';
      avatarWrap.style.display = 'flex';
      bioWrap.style.display = 'flex';
      draftAvatarData = currentUser.avatar || '';
      const liveBio = usersDirectory[currentUser.usernameLower]?.bio ?? currentUser.bio ?? '';
      if (bioInput) bioInput.value = liveBio;
      document.getElementById('authAvatarUrl').value = draftAvatarData.startsWith('http') ? draftAvatarData : '';
      updateAuthAvatarPreview(currentUser.username, draftAvatarData);
      submitBtn.textContent = 'Save Profile →';
    } else {
      tabs.style.display = 'flex';
      userWrap.style.display = 'flex';
      passWrap.style.display = 'flex';
      note.textContent = '🔒 Unique username & password only. No email or phone number required.';
      switchAuthTab(mode === 'register' ? 'register' : 'login');
    }

    openModalWithMotion('authModalBackdrop');
  };

  window.closeAuthModal = function () {
    closeModalWithMotion('authModalBackdrop');
  };

  window.handleBackdropClick = function (e) {
    if (e.target.id === 'authModalBackdrop') closeAuthModal();
  };

  window.switchAuthTab = function (tab) {
    authMode = tab;
    const loginBtn = document.getElementById('tabLoginBtn');
    const regBtn = document.getElementById('tabRegisterBtn');
    const title = document.getElementById('authModalTitle');
    const avatarWrap = document.getElementById('fieldAvatarWrap');
    const bioWrap = document.getElementById('fieldBioWrap');
    const bioInput = document.getElementById('authUserBio');
    const submitBtn = document.getElementById('authSubmitBtn');
    const errEl = document.getElementById('authModalError');

    errEl.classList.remove('show');
    loginBtn.classList.toggle('active', tab === 'login');
    regBtn.classList.toggle('active', tab === 'register');

    if (tab === 'login') {
      title.textContent = 'Sign In to Paper Flow';
      avatarWrap.style.display = 'none';
      bioWrap.style.display = 'none';
      submitBtn.textContent = 'Sign In →';
    } else {
      title.textContent = 'Create Unique Account';
      avatarWrap.style.display = 'flex';
      bioWrap.style.display = 'flex';
      draftAvatarData = '';
      if (bioInput) bioInput.value = '';
      document.getElementById('authAvatarUrl').value = '';
      updateAuthAvatarPreview(document.getElementById('authUsername').value || 'U', '');
      submitBtn.textContent = 'Create Account →';
      [avatarWrap, bioWrap].forEach((el, idx) => {
        if (el && typeof el.animate === 'function') {
          try {
            el.animate(
              [
                { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.98)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
              ],
              { duration: 240, delay: idx * 35, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' }
            );
          } catch (e) {}
        }
      });
    }
  };

  function showAuthError(msg) {
    const errEl = document.getElementById('authModalError');
    errEl.textContent = msg;
    errEl.classList.add('show');
  }

  function updateAuthAvatarPreview(name, src) {
    const prev = document.getElementById('authAvatarPreview');
    const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
    if (src) {
      prev.innerHTML = `<img src="${esc(src)}" alt="Avatar preview" referrerpolicy="no-referrer" onerror="this.parentElement.textContent='${initial}'" />`;
    } else {
      prev.textContent = initial;
    }
  }

  document.getElementById('authUsername').addEventListener('input', (e) => {
    if (authMode === 'register' && !draftAvatarData) {
      updateAuthAvatarPreview(e.target.value, '');
    }
  });

  window.handleAvatarFileSelect = async function (e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      draftAvatarData = await compressImageFile(file, 160, 0.8);
      document.getElementById('authAvatarUrl').value = '';
      const uname = currentUser?.username || document.getElementById('authUsername').value || 'U';
      updateAuthAvatarPreview(uname, draftAvatarData);
    } catch (err) {
      showToast('Could not process image file.');
    }
  };

  window.handleAvatarUrlInput = function () {
    const url = document.getElementById('authAvatarUrl').value.trim();
    draftAvatarData = url;
    const uname = currentUser?.username || document.getElementById('authUsername').value || 'U';
    updateAuthAvatarPreview(uname, draftAvatarData);
  };

  window.clearAuthAvatar = function () {
    draftAvatarData = '';
    document.getElementById('authAvatarUrl').value = '';
    document.getElementById('authAvatarFile').value = '';
    const uname = currentUser?.username || document.getElementById('authUsername').value || 'U';
    updateAuthAvatarPreview(uname, '');
  };

  window.handleAuthSubmit = async function () {
    const submitBtn = document.getElementById('authSubmitBtn');
    const errEl = document.getElementById('authModalError');
    const bioVal = (document.getElementById('authUserBio')?.value || '').trim().slice(0, 300);
    errEl.classList.remove('show');

    // Profile Update Mode (Profile Pic + About/Bio)
    if (authMode === 'profile' && currentUser) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving…';
      try {
        const userRef = getUserDocRef(currentUser.usernameLower);
        const existing = await fetchUserRecord(currentUser.usernameLower);
        if (existing) {
          await deleteDoc(userRef);
        }
        const updatedRecord = {
          title: null,
          body: 'user_profile',
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'user',
          username: currentUser.username,
          usernameLower: currentUser.usernameLower,
          passwordHash: existing?.passwordHash || currentUser.passwordHash || '',
          avatar: draftAvatarData || '',
          bio: bioVal,
          createdAt: existing?.createdAt || Date.now()
        };
        await setDoc(userRef, updatedRecord);
        usersDirectory[currentUser.usernameLower] = {
          username: currentUser.username,
          usernameLower: currentUser.usernameLower,
          avatar: draftAvatarData || '',
          bio: bioVal
        };
        saveSessionUser({
          ...currentUser,
          avatar: draftAvatarData || '',
          bio: bioVal
        });
        closeAuthModal();
        showToast('Profile & About updated!');
      } catch (e) {
        console.error(e);
        showAuthError('Failed to save profile changes. Please try again.');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Save Profile →';
      }
      return;
    }

    const rawUsername = document.getElementById('authUsername').value.trim();
    const password = document.getElementById('authPassword').value;

    if (!rawUsername || rawUsername.length < 3) {
      showAuthError('Username must be at least 3 characters.');
      return;
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(rawUsername)) {
      showAuthError('Username can only contain letters, numbers, underscores, dots, or hyphens.');
      return;
    }
    if (!password || password.length < 4) {
      showAuthError('Password must be at least 4 characters.');
      return;
    }

    const usernameLower = rawUsername.toLowerCase();
    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.textContent = 'Please wait…';

    try {
      const passHash = await hashPassword(password, usernameLower);
      const existingUser = await fetchUserRecord(usernameLower);

      if (authMode === 'register') {
        if (existingUser) {
          showAuthError(`Username "@${rawUsername}" is already taken. Choose another or Sign In.`);
          return;
        }
        const canonicalDisplay = isDeveloperUser(usernameLower) ? 'Marvelist' : rawUsername;
        const newUserDoc = {
          title: null,
          body: 'user_profile',
          tag: 'other',
          alias: canonicalDisplay.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'user',
          username: canonicalDisplay,
          usernameLower,
          passwordHash: passHash,
          avatar: draftAvatarData || '',
          bio: bioVal,
          createdAt: Date.now()
        };
        await setDoc(getUserDocRef(usernameLower), newUserDoc);
        usersDirectory[usernameLower] = {
          username: canonicalDisplay,
          usernameLower,
          avatar: draftAvatarData || '',
          bio: bioVal
        };
        saveSessionUser({
          username: canonicalDisplay,
          usernameLower,
          passwordHash: passHash,
          avatar: draftAvatarData || '',
          bio: bioVal
        });
        document.getElementById('authPassword').value = '';
        closeAuthModal();
        showToast(`Welcome to Paper Flow, @${canonicalDisplay}!`);
      } else {
        if (!existingUser) {
          showAuthError(`No account found for "@${rawUsername}". Click "Create Account" to register it.`);
          return;
        }
        if (existingUser.passwordHash !== passHash) {
          showAuthError('Incorrect password for this username.');
          return;
        }
        usersDirectory[usernameLower] = {
          username: existingUser.username,
          usernameLower,
          avatar: existingUser.avatar || '',
          bio: existingUser.bio || ''
        };
        saveSessionUser({
          username: existingUser.username,
          usernameLower,
          passwordHash: passHash,
          avatar: existingUser.avatar || '',
          bio: existingUser.bio || ''
        });
        document.getElementById('authPassword').value = '';
        closeAuthModal();
        if (!window.isRunningInNativeApp || !window.isRunningInNativeApp()) {
          showToast(`Signed in as @${existingUser.username}`);
        }
      }
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
        showAuthError('Cloud quota temporarily reached — please try again in a few minutes.');
      } else {
        console.error(e);
        showAuthError('Connection error while verifying account.');
      }
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  };

  // ── VIEW USER PROFILE MODAL (ON CLICKING PROFILE IN FLOW OR REPLY) ──────────
  window.openUserProfileModal = async function (displayName, usernameLowerRaw, e) {
    if (e) e.stopPropagation();
    const cleanLower = String(usernameLowerRaw || displayName || '').trim().toLowerCase().replace(/^@/, '');
    if (!cleanLower) return;

    const backdrop = document.getElementById('userProfileModalBackdrop');
    const headerEl = document.getElementById('userProfileModalHeader');
    const bodyEl = document.getElementById('userProfileModalBody');

    // Fetch fresh user record if not yet in directory
    if (!usersDirectory[cleanLower]) {
      try {
        await fetchUserRecord(cleanLower);
      } catch (err) {}
    }

    const dirEntry = usersDirectory[cleanLower];
    const resolvedName = dirEntry?.username || displayName || cleanLower;
    const isDev = isDeveloperUser(cleanLower);
    const isOwnProfile = Boolean(currentUser && currentUser.usernameLower === cleanLower);

    // Fallback bio from posts/comments if user doc wasn't loaded
    let resolvedBio = dirEntry?.bio || (isOwnProfile ? (currentUser.bio || '') : '');
    let resolvedAvatar = dirEntry?.avatar || (isOwnProfile ? (currentUser.avatar || '') : '');
    if (!resolvedBio || !resolvedAvatar) {
      const samplePost = allPosts.find(p => (p.authorUsername || '').toLowerCase() === cleanLower);
      if (samplePost) {
        if (!resolvedAvatar && samplePost.authorAvatar) resolvedAvatar = samplePost.authorAvatar;
        if (!resolvedBio && samplePost.authorBio) resolvedBio = samplePost.authorBio;
      }
    }

    // Count flows and replies by this user
    const userFlowsCount = allPosts.filter(p =>
      (p.authorUsername && p.authorUsername.toLowerCase() === cleanLower) ||
      (p.alias && p.alias.trim().toLowerCase() === cleanLower)
    ).length;

    let userRepliesCount = 0;
    Object.values(commentsByPost).forEach(list => {
      list.forEach(c => {
        if ((c.authorUsername && c.authorUsername.toLowerCase() === cleanLower) ||
            (c.author && c.author.trim().toLowerCase() === cleanLower)) {
          userRepliesCount++;
        }
      });
    });

    headerEl.textContent = `Profile — @${resolvedName}`;
    const avatarHTML = renderAvatarHTML(resolvedName, resolvedAvatar, 'avatar-lg', isDev);
    const badgeHTML = isDev
      ? `<span class="dev-badge">⚡ Developer</span>`
      : `<span class="verified-user-dot">USER</span>`;

    const followerCount = Number(creatorFollowerCountsMap[cleanLower] || 0);
    const karmaStats = computeUserKarmaAndStats(cleanLower);
    const userBadgesRowHTML = renderUserBadgesHTML(cleanLower, false);
    const viewerIsDevMod = Boolean(currentUser && isDeveloperUser(currentUser.usernameLower));
    const isVerifiedUser = Boolean(verifiedUsersMap[cleanLower]);
    const isFollowingThisUser = followedUsersSet.has(cleanLower);
    const createdChannels = (publicChannelsList || []).filter(c => String(c.creatorUsername || '').toLowerCase() === cleanLower);
    const createdChannelsHTML = createdChannels.length > 0
      ? `<div class="profile-about-box">
           <div class="profile-about-label">Public Channels (${createdChannels.length})</div>
           <div style="display:flex; flex-wrap:wrap; gap:0.5rem; margin-top:0.35rem;">
             ${createdChannels.map(ch => `
               <button type="button" class="btn-small" style="font-weight:600;" onclick="closeUserProfileModal(); openPublicChannel('${esc(ch.slug)}')">
                 ${esc(ch.icon || '✦')} c/${esc(ch.slug)}
               </button>
             `).join('')}
           </div>
         </div>`
      : '';

    bodyEl.innerHTML = `
      <div class="profile-view-header-card">
        ${avatarHTML}
        <div class="profile-view-names">
          <div class="profile-view-username">
            <span>@${esc(resolvedName)}</span>
            ${badgeHTML}
          </div>
          <div class="profile-view-handle">${isDev ? 'Creator & Developer of Paper Flow' : 'Paper Flow Community Member'}</div>
          ${userBadgesRowHTML ? `<div class="profile-badges-row">${userBadgesRowHTML}</div>` : ''}
        </div>
        ${!isOwnProfile ? `
          <button type="button" class="btn-follow-toggle ${isFollowingThisUser ? 'following' : ''}" onclick="toggleFollowUser('${esc(cleanLower)}', event); openUserProfileModal('${esc(resolvedName)}', '${esc(cleanLower)}');">
            ${isFollowingThisUser ? 'Following' : 'Follow'}
          </button>
        ` : ''}
      </div>

      <div class="profile-about-box">
        <div class="profile-about-label">About</div>
        ${resolvedBio
          ? `<div class="profile-about-text">${esc(resolvedBio)}</div>`
          : `<div class="profile-about-empty">This user hasn’t added an about section yet.</div>`
        }
      </div>

      <div class="profile-stats-strip">
        <div class="profile-stat-pill">
          <span>Karma</span>
          <strong style="font-variant-numeric:tabular-nums;">${karmaStats.karma}</strong>
        </div>
        <div class="profile-stat-pill">
          <span>Followers</span>
          <strong style="font-variant-numeric:tabular-nums;">${followerCount}</strong>
        </div>
        <div class="profile-stat-pill">
          <span>Flows</span>
          <strong style="font-variant-numeric:tabular-nums;">${userFlowsCount}</strong>
        </div>
        <div class="profile-stat-pill">
          <span>Replies</span>
          <strong style="font-variant-numeric:tabular-nums;">${userRepliesCount}</strong>
        </div>
      </div>

      ${createdChannelsHTML}

      <div style="display: flex; gap: 0.6rem; justify-content: flex-end; flex-wrap: wrap; margin-top: 0.2rem;">
        ${(viewerIsDevMod && !isDev)
          ? `<button type="button" class="btn-small" onclick="toggleVerifyUser('${esc(cleanLower)}', '${esc(resolvedName)}')">${isVerifiedUser ? '✕ Unverify User' : '✓ Verify User'}</button>`
          : ''}
        ${isOwnProfile
          ? `<button type="button" class="btn-small" onclick="exportMyPaperFlowBackup()">💾 Export Backup</button>
             <button type="button" class="btn-post" style="padding: 0.5rem 1.1rem; font-size: 0.72rem;" onclick="closeUserProfileModal(); openAuthModal('profile');">✎ Edit Profile &amp; About</button>`
          : `<button type="button" class="btn-post" style="padding: 0.5rem 1.1rem; font-size: 0.72rem;" onclick="closeUserProfileModal(); openPaperMessagesWithUser('${esc(cleanLower)}', '${esc(resolvedName)}');">🔒 Paper Message @${esc(resolvedName)}</button>`
        }
        <button type="button" class="btn-small" onclick="closeUserProfileModal()">Close</button>
      </div>
    `;

    openModalWithMotion('userProfileModalBackdrop');
  };

  window.closeUserProfileModal = function () {
    closeModalWithMotion('userProfileModalBackdrop');
  };

  window.handleUserProfileBackdropClick = function (e) {
    if (e.target.id === 'userProfileModalBackdrop') {
      closeUserProfileModal();
    }
  };

  window.logoutUser = function () {
    saveSessionUser(null);
    showToast('Signed out.');
  };

  function renderAvatarHTML(name, avatarUrl, sizeClass = '', isDev = false) {
    const initial = (name || 'A').trim().charAt(0).toUpperCase() || 'A';
    const devClass = isDev ? 'avatar-dev' : '';
    if (avatarUrl) {
      return `<span class="avatar ${sizeClass} ${devClass}"><img src="${esc(avatarUrl)}" alt="${esc(name)}" referrerpolicy="no-referrer" onerror="this.parentElement.textContent='${initial}'" /></span>`;
    }
    return `<span class="avatar ${sizeClass} ${devClass}">${esc(initial)}</span>`;
  }

  function renderCategorySelectOptions() {
    const selectEl = document.getElementById('postTag');
    if (!selectEl) return;
    const prevVal = selectEl.value;
    const isDev = Boolean(currentUser && isDeveloperUser(currentUser.usernameLower));

    let optionsHTML = `
      <option value="other">📌 General</option>
      <option value="confession">🔴 Confession</option>
      <option value="story">🔵 Story</option>
      <option value="opinion">🟡 Opinion</option>
      <option value="news">🟢 News / Update</option>
      <option value="question">🟣 Question</option>
    `;
    if (isDev) {
      optionsHTML += `<option value="updates">⚡ Updates (Developer Only)</option>`;
    }
    selectEl.innerHTML = optionsHTML;
    if (prevVal && (prevVal !== 'updates' || isDev)) {
      selectEl.value = prevVal;
    }
  }

  function renderAuthUI() {
    const headerBar = document.getElementById('headerUserBar');
    const bannerUser = document.getElementById('bannerUserStatus');
    const composeIdentity = document.getElementById('composeIdentityBar');
    const composeBadge = document.getElementById('composeAuthBadge');
    const submitBtn = document.getElementById('submitBtn');

    renderCategorySelectOptions();

    if (currentUser) {
      const isDev = isDeveloperUser(currentUser.usernameLower);
      const devBadgeHTML = isDev ? `<span class="dev-badge">⚡ Developer</span>` : '';
      const av = renderAvatarHTML(currentUser.username, currentUser.avatar, '', isDev);

      headerBar.innerHTML = `
        <button class="user-pill-btn" onclick="openAuthModal('profile')" title="Edit Profile &amp; About">
          ${av}
          <span>@${esc(currentUser.username)}</span>
          ${devBadgeHTML}
        </button>
        <button class="btn-small" onclick="logoutUser()" style="border-color: var(--ink); color: var(--ink);">Sign Out</button>
      `;
      syncNotificationUI();
      if (bannerUser) bannerUser.innerHTML = '';
      composeBadge.innerHTML = `@${esc(currentUser.username)} ${devBadgeHTML}`;
      composeIdentity.className = 'compose-identity-bar';
      composeIdentity.innerHTML = `
        <div class="compose-identity-user">
          ${av}
          <span>Posting as <strong>@${esc(currentUser.username)}</strong> ${devBadgeHTML}</span>
        </div>
        <button type="button" class="compose-identity-action" onclick="openAuthModal('profile')">Edit Profile</button>
      `;
      submitBtn.textContent = editingPostId ? 'Save Changes →' : 'Publish Flow →';
    } else {
      headerBar.innerHTML = `
        <button class="btn-login-trigger" onclick="openAuthModal('login')">Sign In / Register</button>
      `;
      if (bannerUser) bannerUser.textContent = '';
      composeBadge.textContent = '🔒 Sign In Required';
      composeIdentity.className = 'compose-identity-bar locked-notice';
      composeIdentity.innerHTML = `
        <div class="compose-identity-user">
          <span>🔒 <strong>Sign in is compulsory</strong> before posting a flow or reply.</span>
        </div>
        <button type="button" class="compose-identity-action" onclick="openAuthModal('login')">Sign In / Register</button>
      `;
      submitBtn.textContent = 'Sign In to Publish →';
    }
  }

  // ── COMPOSE ATTACHMENTS LOGIC (MULTI-PHOTO, LINK PREVIEW, POLLS) ────────────
  window.toggleAttachmentPanel = function (type) {
    const imgPanel = document.getElementById('imageAttachmentPanel');
    const videoPanel = document.getElementById('videoAttachmentPanel');
    const linkPanel = document.getElementById('linkAttachmentPanel');
    const pollPanel = document.getElementById('pollAttachmentPanel');
    const imgBtn = document.getElementById('toggleImgBtn');
    const videoBtn = document.getElementById('toggleVideoBtn');
    const linkBtn = document.getElementById('toggleLinkBtn');
    const pollBtn = document.getElementById('togglePollBtn');

    if (type === 'image' && imgPanel) {
      const open = !imgPanel.classList.contains('open');
      imgPanel.classList.toggle('open', open);
      imgBtn?.classList.toggle('active', open);
    } else if (type === 'video' && videoPanel) {
      const open = !videoPanel.classList.contains('open');
      videoPanel.classList.toggle('open', open);
      videoBtn?.classList.toggle('active', open);
    } else if (type === 'link' && linkPanel) {
      const open = !linkPanel.classList.contains('open');
      linkPanel.classList.toggle('open', open);
      linkBtn?.classList.toggle('active', open);
    } else if (type === 'poll' && pollPanel) {
      const open = !pollPanel.classList.contains('open');
      pollPanel.classList.toggle('open', open);
      pollBtn?.classList.toggle('active', open);
    }
  };

  function renderComposeGalleryStrip() {
    const strip = document.getElementById('composeGalleryStrip');
    if (!strip) return;
    if (!Array.isArray(draftGalleryImages) || draftGalleryImages.length === 0) {
      strip.innerHTML = '';
      return;
    }
    strip.innerHTML = draftGalleryImages.map((src, idx) => `
      <div class="compose-gallery-thumb">
        <img src="${esc(src)}" alt="Photo ${idx + 1}" />
        <button type="button" onclick="removeDraftGalleryImage(${idx})" aria-label="Remove photo ${idx + 1}">✕</button>
      </div>
    `).join('');
  }

  window.removeDraftGalleryImage = function (idx) {
    if (!Array.isArray(draftGalleryImages)) draftGalleryImages = [];
    draftGalleryImages.splice(idx, 1);
    draftImageData = draftGalleryImages[0] || '';
    showComposeImagePreview(draftGalleryImages.length === 1 ? draftGalleryImages[0] : '');
    renderComposeGalleryStrip();
  };

  window.addDraftImageUrl = function () {
    const inp = document.getElementById('postImageUrl');
    const raw = (inp?.value || '').trim();
    if (!raw) return;
    const url = normalizeUrl(raw);
    if (draftGalleryImages.length >= 4) {
      showToast('You can attach up to 4 photos per flow.');
      return;
    }
    if (!draftGalleryImages.includes(url)) {
      draftGalleryImages.push(url);
    }
    draftImageData = draftGalleryImages[0] || '';
    if (inp) inp.value = '';
    showComposeImagePreview(draftGalleryImages.length === 1 ? draftGalleryImages[0] : '');
    renderComposeGalleryStrip();
  };

  window.handlePostImageFile = async function (e) {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    const remaining = Math.max(0, 4 - draftGalleryImages.length);
    if (remaining === 0) {
      showToast('Maximum 4 photos per flow.');
      return;
    }
    const toProcess = files.slice(0, remaining);
    try {
      for (const file of toProcess) {
        const compressed = await compressImageFile(file, 900, 0.76);
        if (compressed) draftGalleryImages.push(compressed);
      }
      draftImageData = draftGalleryImages[0] || '';
      const urlInp = document.getElementById('postImageUrl');
      if (urlInp) urlInp.value = '';
      showComposeImagePreview(draftGalleryImages.length === 1 ? draftGalleryImages[0] : '');
      renderComposeGalleryStrip();
      if (files.length > remaining) {
        showToast('Added first 4 photos (carousel max is 4).');
      }
    } catch (err) {
      showToast('Could not read image file.');
    } finally {
      e.target.value = '';
    }
  };

  window.handlePostImageUrlInput = function () {
    const val = document.getElementById('postImageUrl').value.trim();
    if (draftGalleryImages.length === 0) {
      draftImageData = val;
      showComposeImagePreview(val);
    }
  };

  function showComposeImagePreview(src) {
    const wrap = document.getElementById('composeImgPreviewWrap');
    const img = document.getElementById('composeImgPreview');
    if (!wrap || !img) return;
    if (src && draftGalleryImages.length <= 1) {
      img.src = src;
      wrap.classList.add('show');
    } else {
      img.src = '';
      wrap.classList.remove('show');
    }
  }

  window.clearImageAttachment = function () {
    draftImageData = '';
    draftGalleryImages = [];
    const fi = document.getElementById('postImageFile');
    const iu = document.getElementById('postImageUrl');
    if (fi) fi.value = '';
    if (iu) iu.value = '';
    showComposeImagePreview('');
    renderComposeGalleryStrip();
    document.getElementById('imageAttachmentPanel')?.classList.remove('open');
    document.getElementById('toggleImgBtn')?.classList.remove('active');
  };

  function showComposeVideoPreview(src) {
    const vid = document.getElementById('composeVideoPreview');
    if (!vid) return;
    if (src) {
      vid.src = src;
      vid.style.display = 'block';
    } else {
      vid.removeAttribute('src');
      vid.style.display = 'none';
    }
  }

  window.handlePostVideoFile = function (e) {
    const file = e.target?.files?.[0];
    if (!file) return;
    if (!String(file.type || '').startsWith('video/')) {
      showToast('Please select a valid video file (MP4 or WebM).');
      e.target.value = '';
      return;
    }
    if (file.size > 700 * 1024) {
      showToast('Short video uploads must be under 700 KB (or paste a direct .mp4 URL).');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      draftVideoUrl = String(reader.result || '');
      const vu = document.getElementById('postVideoUrl');
      if (vu) vu.value = '';
      showComposeVideoPreview(draftVideoUrl);
    };
    reader.onerror = () => showToast('Could not read video file.');
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  window.handlePostVideoUrlInput = function () {
    const raw = (document.getElementById('postVideoUrl')?.value || '').trim();
    const url = raw ? normalizeUrl(raw) : '';
    draftVideoUrl = url;
    showComposeVideoPreview(url);
  };

  window.clearVideoAttachment = function () {
    draftVideoUrl = '';
    const vf = document.getElementById('postVideoFile');
    const vu = document.getElementById('postVideoUrl');
    if (vf) vf.value = '';
    if (vu) vu.value = '';
    showComposeVideoPreview('');
    document.getElementById('videoAttachmentPanel')?.classList.remove('open');
    document.getElementById('toggleVideoBtn')?.classList.remove('active');
  };

  function renderComposeLinkPreview(preview) {
    const box = document.getElementById('composeLinkPreviewBox');
    if (!box) return;
    if (!preview || !preview.url) {
      box.innerHTML = '';
      return;
    }
    const safeUrl = esc(preview.url);
    const safeImg = preview.image ? esc(preview.image) : '';
    const safeSite = esc(preview.siteName || preview.domain || '');
    const safeTitle = esc(preview.title || preview.url);
    const safeDesc = esc(preview.description || '');
    box.innerHTML = `
      <a class="pf-link-preview" href="${safeUrl}" target="_blank" rel="noopener noreferrer">
        ${safeImg ? `<img class="pf-link-preview-img" src="${safeImg}" alt="${safeTitle}" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
        <div class="pf-link-preview-body">
          <div class="pf-link-preview-site">${safeSite}</div>
          <div class="pf-link-preview-title">${safeTitle}</div>
          ${safeDesc ? `<div class="pf-link-preview-desc">${safeDesc}</div>` : ''}
        </div>
      </a>
    `;
  }

  window.fetchDraftLinkPreview = async function () {
    const raw = (document.getElementById('postLinkUrl')?.value || '').trim();
    const url = normalizeUrl(raw);
    if (!url) {
      draftLinkPreview = null;
      renderComposeLinkPreview(null);
      return;
    }
    const btn = document.getElementById('btnFetchLinkPreview');
    if (btn) { btn.disabled = true; btn.textContent = 'Fetching…'; }
    try {
      const res = await fetch(`${getApiBaseOrigin()}/api/link-preview?url=${encodeURIComponent(url)}`);
      const data = await res.json();
      if (res.ok && data && data.ok && data.preview) {
        draftLinkPreview = data.preview;
        const titleInp = document.getElementById('postLinkTitle');
        if (titleInp && !titleInp.value.trim() && data.preview.title) {
          titleInp.value = data.preview.title.slice(0, 100);
        }
        renderComposeLinkPreview(draftLinkPreview);
      } else {
        showToast(data?.error || 'Could not load link preview.');
      }
    } catch (e) {
      showToast('Could not fetch link preview.');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Fetch Preview'; }
    }
  };

  window.clearLinkAttachment = function () {
    draftLinkPreview = null;
    const u = document.getElementById('postLinkUrl');
    const t = document.getElementById('postLinkTitle');
    if (u) u.value = '';
    if (t) t.value = '';
    renderComposeLinkPreview(null);
    document.getElementById('linkAttachmentPanel')?.classList.remove('open');
    document.getElementById('toggleLinkBtn')?.classList.remove('active');
  };

  window.addPollOptionInput = function () {
    const wrap = document.getElementById('pollBuilderOptions');
    if (!wrap) return;
    const count = wrap.querySelectorAll('.poll-builder-row').length;
    if (count >= 4) {
      showToast('Polls support up to 4 options.');
      return;
    }
    const row = document.createElement('div');
    row.className = 'poll-builder-row';
    row.innerHTML = `
      <input type="text" class="poll-opt-input" placeholder="Option ${count + 1}" maxlength="80" />
      <button type="button" class="btn-comment-del" onclick="removePollOptionRow(this)" aria-label="Remove option">✕</button>
    `;
    wrap.appendChild(row);
  };

  window.removePollOptionRow = function (btnEl) {
    const wrap = document.getElementById('pollBuilderOptions');
    if (!wrap || wrap.querySelectorAll('.poll-builder-row').length <= 2) return;
    btnEl?.closest('.poll-builder-row')?.remove();
  };

  window.clearPollAttachment = function () {
    const q = document.getElementById('postPollQuestion');
    if (q) q.value = '';
    const wrap = document.getElementById('pollBuilderOptions');
    if (wrap) {
      wrap.innerHTML = `
        <div class="poll-builder-row"><input type="text" class="poll-opt-input" placeholder="Option 1" maxlength="80" /></div>
        <div class="poll-builder-row"><input type="text" class="poll-opt-input" placeholder="Option 2" maxlength="80" /></div>
      `;
    }
    const dur = document.getElementById('postPollDuration');
    if (dur) dur.value = '72';
    document.getElementById('pollAttachmentPanel')?.classList.remove('open');
    document.getElementById('togglePollBtn')?.classList.remove('active');
  };

  function collectDraftPoll(fallbackQuestion) {
    const inputs = Array.from(document.querySelectorAll('#pollBuilderOptions .poll-opt-input'));
    const options = inputs
      .map((inp, idx) => ({ id: `opt_${idx}`, text: (inp.value || '').trim().slice(0, 80) }))
      .filter(o => o.text.length > 0);
    if (options.length < 2) return null;
    const rawQ = (document.getElementById('postPollQuestion')?.value || '').trim();
    const hours = Number(document.getElementById('postPollDuration')?.value || 0);
    return {
      question: (rawQ || fallbackQuestion || 'Community Poll').slice(0, 140),
      options: options.slice(0, 4),
      expiresAt: hours > 0 ? Date.now() + hours * 3600 * 1000 : null
    };
  }

  function normalizeUrl(raw) {
    if (!raw) return '';
    const w = pfWasmCall('normalize_url', String(raw));
    if (w !== null) return w;
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return 'https://' + trimmed;
  }

  // ── SUBMIT FLOW (COMPULSORY SIGN-IN) ────────────────────────────────────────
  window.submitPost = async function () {
    if (!currentUser) {
      showToast('Please sign in with your username before posting!');
      openAuthModal('login');
      return;
    }

    const title = document.getElementById('postTitle').value.trim();
    const body  = document.getElementById('postBody').value.trim();
    const selectedTag = document.getElementById('postTag').value;
    const selectedChannel = (document.getElementById('postChannel')?.value || '').trim().toLowerCase();
    const rawLinkUrl = document.getElementById('postLinkUrl').value.trim();
    const linkTitle = document.getElementById('postLinkTitle').value.trim();
    const linkUrl = normalizeUrl(rawLinkUrl);

    const pendingUrl = document.getElementById('postImageUrl')?.value.trim();
    const effectiveGallery = draftGalleryImages.length > 0
      ? draftGalleryImages.slice(0, 4)
      : (draftImageData ? [draftImageData] : (pendingUrl ? [normalizeUrl(pendingUrl)] : []));
    const primaryImage = effectiveGallery[0] || '';
    const draftPoll = collectDraftPoll(title || body.slice(0, 80));
    const pendingVideoUrl = (document.getElementById('postVideoUrl')?.value || '').trim();
    const effectiveVideoUrl = draftVideoUrl || (pendingVideoUrl ? normalizeUrl(pendingVideoUrl) : '');

    if (selectedChannel) {
      const targetCh = getChannelBySlug(selectedChannel);
      if (targetCh && isUserBannedInChannel(targetCh, currentUser.usernameLower)) {
        showToast(`You are banned from posting in c/${selectedChannel}.`);
        return;
      }
    }

    const isDev = isDeveloperUser(currentUser.usernameLower);
    if (selectedTag === 'updates' && !isDev) {
      showToast('Only @Marvelist can post in Updates.');
      return;
    }

    if (!body && !primaryImage && !effectiveVideoUrl && !linkUrl && !draftPoll) {
      showToast('Write something or attach a photo, video, link, or poll first!');
      return;
    }

    const btn = document.getElementById('submitBtn');
    btn.disabled = true;
    const isEditing = Boolean(editingPostId);
    btn.textContent = isEditing ? 'Saving…' : 'Publishing…';

    const syncRichPostMeta = (postId) => {
      if (!postId) return;
      const metaPayload = { actorKey: getSocialActorKeyForChannels() };
      let hasMeta = false;
      if (effectiveGallery.length > 0) {
        postGalleriesMap[postId] = effectiveGallery;
        metaPayload.gallery = effectiveGallery;
        hasMeta = true;
      }
      if (draftLinkPreview && draftLinkPreview.url) {
        postLinkPreviewsMap[postId] = draftLinkPreview;
        metaPayload.linkPreview = draftLinkPreview;
        hasMeta = true;
      }
      if (draftPoll) {
        firestorePollDefsByPost[postId] = draftPoll;
        recomputeMergedPoll(postId);
        safeFirestoreSet(`__polldef__${sanitizeFirestoreDocSegment(postId, 48)}`, {
          docType: 'poll_def',
          postId,
          question: draftPoll.question || '',
          expiresAt: draftPoll.expiresAt || null,
          options: draftPoll.options || [],
          updatedAt: Date.now()
        });
        metaPayload.poll = draftPoll;
        hasMeta = true;
      }
      if (hasMeta) {
        fetch(`${getApiBaseOrigin()}/api/posts/${encodeURIComponent(postId)}/meta`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(metaPayload)
        }).then(r => r.ok ? r.json() : null).then(d => {
          if (d && d.ok) {
            if (d.poll && !firestorePollDefsByPost[postId]) postPollsMap[postId] = d.poll;
            if (d.gallery) postGalleriesMap[postId] = d.gallery;
            if (d.linkPreview) postLinkPreviewsMap[postId] = d.linkPreview;
            const p = findPostAnywhere(postId);
            if (p) updateCardInteractionsInPlace(p);
          }
        }).catch(() => {});
      }
    };

    const mirrorPostToChannelServer = (postObj) => {
      if (!selectedChannel || !postObj || !postObj.id) return;
      postChannelsMap[postObj.id] = selectedChannel;
      fetch(`${getApiBaseOrigin()}/api/channels/${encodeURIComponent(selectedChannel)}/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post: { ...postObj, channelSlug: selectedChannel },
          gallery: effectiveGallery.length > 0 ? effectiveGallery : undefined,
          linkPreview: (draftLinkPreview && draftLinkPreview.url) ? draftLinkPreview : undefined,
          poll: draftPoll || undefined
        })
      }).catch(() => {});
    };

    const resetComposeDrafts = () => {
      document.getElementById('postTitle').value = '';
      document.getElementById('postBody').value  = '';
      document.getElementById('postTag').value   = 'other';
      try { localStorage.removeItem(POST_DRAFT_KEY); } catch (_) {}
      const banner = document.getElementById('composeDraftBanner');
      if (banner) banner.style.display = 'none';
      clearImageAttachment();
      clearVideoAttachment();
      clearLinkAttachment();
      clearPollAttachment();
      closeComposeModal();
    };

    try {
      if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
        throw { code: 'resource-exhausted', message: 'Quota cooldown active' };
      }
      const firestoreTag = selectedTag === 'updates' ? 'other' : selectedTag;

      if (isEditing) {
        const targetPostId = editingPostId;
        const existingPost = allPosts.find(p => p.id === targetPostId);
        if (!existingPost || !canCurrentUserEditPost(existingPost)) {
          showToast('You can only edit your own flows.');
          return;
        }

        const updatedPayload = {
          title: title || null,
          body: body || ' ',
          hasEmptyBody: !body,
          tag: firestoreTag,
          customCategory: selectedTag === 'updates' ? 'updates' : null,
          channelSlug: selectedChannel || null,
          alias: (existingPost.alias || currentUser.username).slice(0, 30),
          authorUsername: existingPost.authorUsername || currentUser.usernameLower,
          authorAvatar: currentUser.avatar || existingPost.authorAvatar || '',
          authorBio: (usersDirectory[currentUser.usernameLower]?.bio ?? currentUser.bio ?? '').slice(0, 300),
          ownerToken: existingPost.ownerToken || `user:${currentUser.usernameLower}`,
          imageUrl: primaryImage || null,
          videoUrl: effectiveVideoUrl || null,
          gallery: effectiveGallery.length > 1 ? effectiveGallery : null,
          linkUrl: linkUrl || null,
          linkTitle: linkTitle || null,
          linkPreview: (draftLinkPreview && draftLinkPreview.url) ? draftLinkPreview : null,
          editedAt: Date.now(),
          ts: serverTimestamp()
        };

        const postRef = doc(db, "posts", targetPostId);
        await deleteDoc(postRef);
        await setDoc(postRef, updatedPayload);
        syncRichPostMeta(targetPostId);
        if (selectedChannel) {
          mirrorPostToChannelServer({ ...updatedPayload, id: targetPostId, ts: Date.now(), createdAt: Date.now() });
        }
        emitMentionActivities(`${title} ${body}`, targetPostId, selectedChannel);
        resetComposeDrafts();
        showToast('Flow updated!');
      } else {
        const payload = {
          title: title || null,
          body: body || ' ',
          hasEmptyBody: !body,
          tag: firestoreTag,
          customCategory: selectedTag === 'updates' ? 'updates' : null,
          channelSlug: selectedChannel || null,
          alias: currentUser.username.slice(0, 30),
          authorUsername: currentUser.usernameLower,
          authorAvatar: currentUser.avatar || '',
          authorBio: (usersDirectory[currentUser.usernameLower]?.bio ?? currentUser.bio ?? '').slice(0, 300),
          ownerToken: `user:${currentUser.usernameLower}`,
          imageUrl: primaryImage || null,
          videoUrl: effectiveVideoUrl || null,
          gallery: effectiveGallery.length > 1 ? effectiveGallery : null,
          linkUrl: linkUrl || null,
          linkTitle: linkTitle || null,
          linkPreview: (draftLinkPreview && draftLinkPreview.url) ? draftLinkPreview : null,
          ts: serverTimestamp()
        };

        const newDocRef = await addDoc(postsCol, payload);
        syncRichPostMeta(newDocRef.id);
        if (selectedChannel) {
          mirrorPostToChannelServer({ ...payload, id: newDocRef.id, ts: Date.now(), createdAt: Date.now() });
        }
        emitMentionActivities(`${title} ${body}`, newDocRef.id, selectedChannel);

        // If developer created this flow, send push broadcast to all subscribed users
        if (isDev) {
          fetch(`${getApiBaseOrigin()}/api/push-notify-developer-flow`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              postId: newDocRef.id,
              title: title || 'New Flow from Developer',
              body: (body || '').slice(0, 150),
              author: currentUser.username
            })
          }).catch(() => {});
        }

        resetComposeDrafts();
        showToast(selectedChannel ? `Published to c/${selectedChannel}!` : 'Flow published to the board!');
      }
    } catch (e) {
      const isQuotaOrNet = isQuotaError(e) ||
                           /network|offline|unavailable/i.test(String(e?.message || ''));
      if (isQuotaOrNet) {
        if (isQuotaError(e)) {
          markFirestoreQuotaExhausted();
        } else {
          isFirestoreQuotaExhausted = true;
        }
        const localPostId = 'local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const localFlow = {
          id: localPostId,
          title: title || null,
          body: body,
          tag: selectedTag,
          customCategory: (isDev && selectedTag === 'updates') ? 'updates' : null,
          channelSlug: selectedChannel || null,
          alias: currentUser ? currentUser.username.slice(0, 30) : 'Anonymous',
          authorUsername: currentUser?.usernameLower || '',
          authorAvatar: currentUser?.avatar || '',
          authorBio: (usersDirectory[currentUser?.usernameLower]?.bio ?? currentUser?.bio ?? '').slice(0, 300),
          ownerToken: currentUser ? `user:${currentUser.usernameLower}` : `guest:${localPostId}`,
          imageUrl: primaryImage || null,
          videoUrl: effectiveVideoUrl || null,
          gallery: effectiveGallery.length > 1 ? effectiveGallery : null,
          linkUrl: linkUrl || null,
          linkTitle: linkTitle || null,
          linkPreview: (draftLinkPreview && draftLinkPreview.url) ? draftLinkPreview : null,
          ts: Date.now(),
          createdAt: Date.now(),
          isLocal: true
        };
        allPosts.unshift(localFlow);
        syncRichPostMeta(localPostId);
        if (selectedChannel) mirrorPostToChannelServer(localFlow);
        emitMentionActivities(`${title} ${body}`, localPostId, selectedChannel);
        saveCachedBoardPosts(allPosts);
        renderAll();

        resetComposeDrafts();
        showToast(selectedChannel ? `Published to c/${selectedChannel}!` : '✨ Flow saved to your board locally!');
      } else {
        showToast(isEditing ? 'Error updating flow.' : 'Error publishing flow.');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = editingPostId ? 'Save Changes →' : (currentUser ? 'Publish Flow →' : 'Sign In to Publish →');
    }
  };

  // ── OWNERSHIP & DEVELOPER MODERATION CHECK ──────────────────────────────────
  function isPostAuthoredByUser(post, user) {
    if (!user) return false;
    if (post.authorUsername && post.authorUsername.toLowerCase() === user.usernameLower) {
      return true;
    }
    if (post.alias && post.alias.trim().toLowerCase() === user.usernameLower) {
      return true;
    }
    if (post.ownerToken && (post.ownerToken === `user:${user.usernameLower}` || post.ownerToken === `user_${user.usernameLower}`)) {
      return true;
    }
    return false;
  }

  function canCurrentUserEditPost(post) {
    if (!currentUser) return false;
    return isPostAuthoredByUser(post, currentUser);
  }

  function canCurrentUserDeletePost(post) {
    if (!currentUser) return false;
    if (isDeveloperUser(currentUser.usernameLower)) {
      return true;
    }
    return isPostAuthoredByUser(post, currentUser);
  }

  function findPostAnywhere(id) {
    if (!id) return null;
    return (
      allPosts.find(p => p.id === id) ||
      aiTechNewsItems.find(p => p.id === id) ||
      firestoreAiNewsMap[id] ||
      starredPostsArchiveMap[id] ||
      null
    );
  }

  // ── PER-USER NEWS PREFERENCE TRACKING & ENTITY PERSONALIZATION ──────────────
  const CLIENT_ENTITY_STOP_WORDS = new Set([
    'the','and','for','with','that','this','from','into','your','have','more','about','what','when',
    'where','which','their','there','will','would','could','after','before','using','first','second',
    'third','final','news','update','updates','report','reports','says','said','new','latest',
    'breaking','watch','video','trailer','trailers','teaser','official','review','reviews','guide',
    'how','why','best','top','year','years','day','days','week','month','today','now','just','over',
    'under','back','still','next','here','look','makes','make','made','gets','getting','revealed',
    'reveals','announces','announced','launches','launched','release','released','releases','date',
    'dates','map','maps','coming','soon','full','detail','details','everything','know','need','fans',
    'story','stories','paper','flow','briefing','verified','editorial','summary','source','season',
    'episode','part','chapter','leak','leaks','leaked','rumor','rumors','box','office','movie',
    'movies','film','films','game','games','gaming','show','series','edition','exclusive','inside',
    'price','specs','feature','features','gameplay','interview','poster','cast','casting','sequel',
    'remake','reboot','streaming','online','free','download','deal','deals','sale','roundup'
  ]);

  const CLIENT_KNOWN_ENTITY_PATTERNS = [
    { label: 'GTA 6', regex: /\b(gta\s*(?:6|vi)|grand\s+theft\s+auto\s*(?:6|vi)?|rockstar\s+games?)\b/i },
    { label: 'PS5', regex: /\b(ps5|playstation\s*5|ps5\s*pro)\b/i },
    { label: 'PS6', regex: /\b(ps6|playstation\s*6)\b/i },
    { label: 'Xbox', regex: /\b(xbox|game\s*pass)\b/i },
    { label: 'Nintendo Switch 2', regex: /\b(switch\s*2|nintendo\s+switch)\b/i },
    { label: 'Nintendo', regex: /\b(nintendo|zelda|mario|pokemon|pokémon)\b/i },
    { label: 'Minecraft', regex: /\bminecraft\b/i },
    { label: 'Fortnite', regex: /\bfortnite\b/i },
    { label: 'Call of Duty', regex: /\b(call\s+of\s+duty|warzone|black\s+ops)\b/i },
    { label: 'Valorant', regex: /\bvalorant\b/i },
    { label: 'Elden Ring', regex: /\belden\s+ring\b/i },
    { label: 'Cyberpunk', regex: /\bcyberpunk\b/i },
    { label: 'Spider-Man', regex: /\bspider[\s-]*man\b/i },
    { label: 'Avengers', regex: /\b(avengers|doomsday|secret\s+wars)\b/i },
    { label: 'Marvel', regex: /\b(marvel|mcu|marvel\s+studios)\b/i },
    { label: 'Deadpool', regex: /\bdeadpool\b/i },
    { label: 'X-Men', regex: /\bx[\s-]*men\b/i },
    { label: 'Batman', regex: /\b(batman|gotham)\b/i },
    { label: 'Superman', regex: /\bsuperman\b/i },
    { label: 'Star Wars', regex: /\bstar\s+wars\b/i },
    { label: 'Shah Rukh Khan', regex: /\b(shah\s+rukh\s+khan|srk)\b/i },
    { label: 'Salman Khan', regex: /\bsalman\s+khan\b/i },
    { label: 'Ranbir Kapoor', regex: /\branbir\s+kapoor\b/i },
    { label: 'Alia Bhatt', regex: /\balia\s+bhatt\b/i },
    { label: 'Bollywood', regex: /\bbollywood\b/i },
    { label: 'Hollywood', regex: /\bhollywood\b/i },
    { label: 'OpenAI', regex: /\b(openai|chatgpt|gpt[\s-]*[45o]|sora)\b/i },
    { label: 'Claude AI', regex: /\b(anthropic|claude\s*(?:3|4|ai|code)?)\b/i },
    { label: 'Google Gemini', regex: /\b(google\s+gemini|gemini\s*(?:2|3|pro|flash|ai))\b/i },
    { label: 'NVIDIA', regex: /\b(nvidia|rtx\s*\d*|geforce|blackwell|cuda)\b/i },
    { label: 'Apple', regex: /\b(apple|iphone\s*\d*|ipad|macbook|ios\s*\d*)\b/i },
    { label: 'Tesla', regex: /\b(tesla|cybertruck)\b/i },
    { label: 'SpaceX', regex: /\b(spacex|starship|falcon\s*9)\b/i },
    { label: 'NASA', regex: /\b(nasa|artemis|james\s+webb|jwst)\b/i },
    { label: 'Quantum Computing', regex: /\bquantum\s+comput/i },
    { label: 'Linux', regex: /\blinux\b/i },
    { label: 'Bitcoin', regex: /\b(bitcoin|btc)\b/i }
  ];

  const CLIENT_HIGH_SIGNAL_SHORT_TOKENS = new Set([
    'gta','ps5','ps6','mcu','dcu','srk','ai','llm','gpu','cpu','ios','vr','ar','ufc','f1','nba','nfl','ipl','ev'
  ]);

  function extractClientPreferenceEntities(title = '', sourceName = '') {
    const raw = String(title || '').trim();
    if (!raw) return [];
    const found = [];
    const seen = new Set();
    const addEntity = (label) => {
      const clean = String(label || '').replace(/\s+/g, ' ').trim();
      const lower = clean.toLowerCase();
      if (!clean || clean.length < 2 || seen.has(lower) || CLIENT_ENTITY_STOP_WORDS.has(lower)) return;
      seen.add(lower);
      found.push(clean);
    };

    for (const pat of CLIENT_KNOWN_ENTITY_PATTERNS) {
      if (pat.regex.test(raw)) addEntity(pat.label);
    }

    // Alphanumeric franchise / version tokens like "GTA 6", "iPhone 17", "Switch 2", "GPT 5"
    const versionMatches = raw.match(/\b[A-Za-z][A-Za-z0-9-]{1,14}\s+(?:\d{1,3}|[IVX]{2,4})\b/g) || [];
    for (const m of versionMatches) {
      const firstWord = m.split(/\s+/)[0].toLowerCase();
      if (!CLIENT_ENTITY_STOP_WORDS.has(firstWord)) addEntity(m);
    }

    // Multi-word capitalized proper noun phrases (e.g., "Vice City", "Christopher Nolan", "Doctor Doom")
    const properMatches = raw.match(/\b[A-Z][A-Za-z0-9'-]+(?:\s+[A-Z][A-Za-z0-9'-]+){1,2}\b/g) || [];
    for (const phrase of properMatches) {
      const words = phrase.split(/\s+/);
      if (words.length < 2 || !words.every(w => !CLIENT_ENTITY_STOP_WORDS.has(w.toLowerCase()))) continue;
      if (sourceName && phrase.toLowerCase() === String(sourceName).trim().toLowerCase()) continue;
      addEntity(phrase);
    }

    // High-signal short tokens
    const tokens = raw.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      if (CLIENT_HIGH_SIGNAL_SHORT_TOKENS.has(tok)) addEntity(tok.toUpperCase());
    }

    return found.slice(0, 6);
  }

  function expandClientEntityAliases(entityLabel) {
    const lower = String(entityLabel || '').trim().toLowerCase();
    if (!lower) return [];
    const aliases = [lower];
    if (lower === 'gta 6' || lower === 'gta vi' || lower.includes('grand theft auto')) {
      aliases.push('gta 6', 'gta vi', 'grand theft auto 6', 'grand theft auto vi', 'grand theft auto', 'rockstar', 'vice city');
    } else if (lower === 'ps5') {
      aliases.push('playstation 5', 'ps5 pro');
    } else if (lower === 'marvel' || lower === 'mcu') {
      aliases.push('marvel', 'mcu', 'avengers', 'marvel studios');
    } else if (lower === 'shah rukh khan' || lower === 'srk') {
      aliases.push('shah rukh khan', 'srk');
    } else if (lower === 'openai') {
      aliases.push('openai', 'chatgpt', 'gpt-5', 'gpt-4');
    } else if (lower === 'nvidia') {
      aliases.push('nvidia', 'rtx', 'geforce');
    }
    return Array.from(new Set(aliases));
  }

  function detectClientTopicTags(title, body = '') {
    const combined = `${title || ''} ${body || ''}`.toLowerCase();
    const tags = [];
    const rules = [
      ['LLMs & Foundation Models', /\b(llm|gpt|claude|gemini|llama|mistral|deepseek|qwen|openai|anthropic|foundation model|reasoning|o1|o3)\b/i],
      ['AI Agents & Coding', /\b(agent|agentic|coding|copilot|cursor|codegen|autonomy|workflow|tool use|mcp|developer tool|ide)\b/i],
      ['GPUs, Chips & Hardware', /\b(gpu|nvidia|amd|intel|tpu|tsmc|chip|semiconductor|silicon|npu|cuda|hardware)\b/i],
      ['Gaming & Franchises', /\b(gta|grand theft auto|playstation|ps5|xbox|nintendo|switch|steam|gaming|esports|rockstar|elden ring|fortnite|minecraft|call of duty)\b/i],
      ['Marvel & Superhero Cinema', /\b(marvel|mcu|avengers|spider-man|deadpool|x-men|fantastic four|doctor doom|dc studios|batman|superman)\b/i],
      ['Cinema & Bollywood', /\b(bollywood|hollywood|box office|trailer|oscar|film|movie|cinema|shah rukh|salman|ranbir|director)\b/i],
      ['Science & Space', /\b(quantum|fusion|biotech|protein|alphafold|space|spacex|nasa|physics|astronomy|neuroscience|discovery)\b/i],
      ['Curiosities & Facts', /\b(fact|history|archaeology|mystery|ancient|did you know|weird|nature|wildlife)\b/i],
    ];
    for (const [label, regex] of rules) {
      if (regex.test(combined)) tags.push(label);
    }
    if (tags.length === 0) tags.push('Emerging Tech');
    return tags;
  }

  function getTopPreferredEntitiesForQuery(maxCount = 4) {
    const aiProf = (userNewsDb && userNewsDb.aiProfile) ? userNewsDb.aiProfile : null;
    const rawList = (aiProf && Array.isArray(aiProf.preferredEntities) && aiProf.preferredEntities.length > 0)
      ? aiProf.preferredEntities
      : (Array.isArray(userNewsDb?.preferredEntities) ? userNewsDb.preferredEntities : []);
    const fallbackKw = (aiProf && Array.isArray(aiProf.preferredKeywords)) ? aiProf.preferredKeywords : [];
    const merged = [];
    const seen = new Set();
    [...rawList, ...fallbackKw].forEach(item => {
      const clean = String(item || '').trim();
      const lower = clean.toLowerCase();
      if (!clean || clean.length < 2 || seen.has(lower) || CLIENT_ENTITY_STOP_WORDS.has(lower)) return;
      seen.add(lower);
      merged.push(clean);
    });
    return merged.slice(0, maxCount);
  }

  // Session-locked news score cache so liking/starring a card never re-orders the feed mid-read
  window.resetLockedNewsScores = function () {
    lockedNewsScoresMap = {};
  };

  function scoreNewsItemForCurrentUser(item) {
    if (!item) return { score: 0, matchReason: '', topics: [] };
    if (item.id && lockedNewsScoresMap[item.id]) {
      return lockedNewsScoresMap[item.id];
    }
    const itemCat = String(item.categoryKey || getRigidNewsCategoryKey(item) || '').toLowerCase();
    const topics = Array.isArray(item.topicTags) && item.topicTags.length > 0
      ? item.topicTags
      : detectClientTopicTags(item.title || '', item.body || '');

    // Never apply general personalization signals to Hotties (18+) items
    if (itemCat === 'hotties') {
      const hRes = { score: 50, matchReason: '', topics };
      if (item.id) lockedNewsScoresMap[item.id] = hRes;
      return hRes;
    }

    const serverScore = Number(item.relevanceScore || item.interestScore || item.personalizedScore || 0);
    let score = serverScore > 0 ? serverScore : 55;
    if (item.isPersonalizedPick) score += 28;

    const aiProf = (userNewsDb && userNewsDb.aiProfile) ? userNewsDb.aiProfile : null;
    const entityWeights = (aiProf && aiProf.entityWeights) || (userNewsDb && userNewsDb.entityWeights) || {};
    const categoryWeights = (aiProf && aiProf.categoryWeights) || (userNewsDb && userNewsDb.categoryWeights) || {};
    const weights = (aiProf && aiProf.topicWeights) || (userNewsDb && userNewsDb.topicWeights) || {};
    const topTopicsList = (aiProf && (aiProf.preferredTopics || aiProf.topTopics)) || [];
    const prefKeywords = (aiProf && aiProf.preferredKeywords) || [];

    const titleLower = String(item.title || '').toLowerCase();
    const bodyLower = `${item.body || ''} ${item.sourceName || ''}`.toLowerCase();
    const hay = `${titleLower} ${bodyLower}`;

    // 1. Exact entity / franchise match (e.g. GTA 6) — highest priority
    const matchedEntities = [];
    const entityEntries = Object.entries(entityWeights).sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0));
    for (const [entLabel, rawW] of entityEntries) {
      const w = Number(rawW) || 0;
      if (w <= 0) continue;
      const aliases = expandClientEntityAliases(entLabel);
      const inTitle = aliases.some(al => al.length >= 2 && titleLower.includes(al));
      const inBody = !inTitle && aliases.some(al => al.length >= 2 && bodyLower.includes(al));
      if (inTitle) {
        score += Math.min(240, 120 + w * 10);
        if (matchedEntities.length < 2) matchedEntities.push(entLabel);
      } else if (inBody) {
        score += Math.min(130, 55 + w * 5);
        if (matchedEntities.length < 2) matchedEntities.push(entLabel);
      }
    }

    // 2. Category affinity match
    const catW = Number(categoryWeights[itemCat]) || 0;
    if (catW > 0) {
      score += Math.min(60, 16 + catW * 3.5);
    }

    // 3. Broad topic match
    const matchedTopics = [];
    for (const t of topics) {
      const w = Number(weights[t]) || (topTopicsList.includes(t) ? 4 : 0);
      if (w > 0) {
        score += Math.min(48, w * 5);
        if (matchedTopics.length < 2) matchedTopics.push(t);
      }
    }

    // 4. Keyword match
    const matchedKeywords = [];
    for (const kw of prefKeywords) {
      const cleanKw = String(kw || '').trim();
      if (cleanKw.length >= 2 && hay.includes(cleanKw.toLowerCase())) {
        score += titleLower.includes(cleanKw.toLowerCase()) ? 24 : 12;
        if (matchedKeywords.length < 2) matchedKeywords.push(cleanKw);
      }
    }

    // Recency boost so fresh stories stay competitive
    const pubMs = getPostTimestampMs(item);
    if (pubMs > 0) {
      const ageHours = Math.max(0, (Date.now() - pubMs) / (1000 * 60 * 60));
      if (ageHours <= 6) score += 16;
      else if (ageHours <= 24) score += 10;
      else if (ageHours <= 72) score += 4;
    }

    let matchReason = item.matchReason || '';
    if (matchedEntities.length > 0) {
      matchReason = `Because you liked ${matchedEntities[0]}`;
    } else if (!matchReason) {
      if (item.personalizedEntity) {
        matchReason = `Because you liked ${item.personalizedEntity}`;
      } else if (matchedKeywords.length > 0) {
        matchReason = `Because you liked ${matchedKeywords[0]}`;
      } else if (matchedTopics.length > 0) {
        matchReason = `Matches your interest in ${matchedTopics[0]}`;
      }
    }

    const result = { score: Math.round(score), matchReason, topics };
    if (item.id) {
      lockedNewsScoresMap[item.id] = result;
    }
    return result;
  }

  window.analyzeUserNewsTasteWithAi = async function (force = false) {
    try {
      const userKey = getCanonicalNewsProfileKey();
      const baseOrigin = getApiBaseOrigin();
      const res = await fetch(`${baseOrigin}/api/user-news-profile/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userKey,
          username: currentUser?.username || 'Reader',
          interactions: (userNewsDb && Array.isArray(userNewsDb.interactions)) ? userNewsDb.interactions : [],
          force: Boolean(force)
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.profile) {
          const prof = data.profile;
          prof.preferredTopics = prof.preferredTopics || prof.topTopics || [];
          prof.topTopics = prof.topTopics || prof.preferredTopics || [];
          prof.preferredEntities = Array.isArray(prof.preferredEntities) ? prof.preferredEntities : (userNewsDb.preferredEntities || []);
          prof.entityWeights = (prof.entityWeights && typeof prof.entityWeights === 'object') ? prof.entityWeights : (userNewsDb.entityWeights || {});
          prof.categoryWeights = (prof.categoryWeights && typeof prof.categoryWeights === 'object') ? prof.categoryWeights : (userNewsDb.categoryWeights || {});
          prof.tasteSummary = prof.tasteSummary || prof.personaSummary || '';
          prof.personaSummary = prof.personaSummary || prof.tasteSummary || '';
          userNewsDb.aiProfile = prof;
          userNewsDb.preferredEntities = prof.preferredEntities;
          userNewsDb.entityWeights = prof.entityWeights;
          userNewsDb.categoryWeights = prof.categoryWeights;
          if (prof.topicWeights && typeof prof.topicWeights === 'object') {
            userNewsDb.topicWeights = prof.topicWeights;
          }
          userNewsDb.updatedAt = Date.now();
          saveUserNewsDb();
          if (force) {
            window.resetLockedNewsScores();
            renderFeed();
          }
          return prof;
        }
      }
    } catch (e) {}
    return userNewsDb?.aiProfile || null;
  };

  function recomputeClientUserNewsProfile() {
    const topicWeights = {};
    const entityWeights = {};
    const categoryWeights = {};
    const keywordCounts = {};
    const list = Array.isArray(userNewsDb.interactions) ? userNewsDb.interactions : [];

    list.forEach(it => {
      if (!it || String(it.categoryKey || '').toLowerCase() === 'hotties') return;
      const w = it.action === 'star' ? 9 : (it.action === 'like' ? 8 : (it.action === 'share' ? 6 : 2));
      if (it.categoryKey && it.categoryKey !== 'all_news') {
        categoryWeights[it.categoryKey] = (categoryWeights[it.categoryKey] || 0) + w;
      }
      (it.topicTags || []).forEach(t => {
        topicWeights[t] = (topicWeights[t] || 0) + w;
      });
      const entities = (Array.isArray(it.entities) && it.entities.length > 0)
        ? it.entities
        : extractClientPreferenceEntities(it.title || '', it.sourceName || '');
      entities.forEach(ent => {
        entityWeights[ent] = (entityWeights[ent] || 0) + w * 1.5;
      });
      String(it.title || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, ' ')
        .split(/\s+/)
        .filter(wd => (wd.length >= 4 || CLIENT_HIGH_SIGNAL_SHORT_TOKENS.has(wd)) && !CLIENT_ENTITY_STOP_WORDS.has(wd))
        .forEach(wd => {
          keywordCounts[wd] = (keywordCounts[wd] || 0) + w;
        });
    });

    const preferredEntities = Object.entries(entityWeights).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k]) => k);
    const preferredCategories = Object.entries(categoryWeights).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k);
    const topTopics = Object.entries(topicWeights).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k);
    const preferredKeywords = Array.from(new Set([
      ...preferredEntities,
      ...Object.entries(keywordCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k)
    ])).slice(0, 12);

    const summaryStr = preferredEntities.length > 0
      ? `Tailored for your interest in ${preferredEntities.slice(0, 3).join(', ')}.`
      : (topTopics.length > 0
          ? `Tailored for your interest in ${topTopics.slice(0, 2).join(' & ')}.`
          : 'Personalized from the news you like, star, and read.');

    userNewsDb.topicWeights = topicWeights;
    userNewsDb.entityWeights = entityWeights;
    userNewsDb.categoryWeights = categoryWeights;
    userNewsDb.preferredEntities = preferredEntities;
    userNewsDb.aiProfile = {
      ...(userNewsDb.aiProfile || {}),
      preferredEntities,
      entityWeights,
      preferredCategories,
      categoryWeights,
      topTopics,
      preferredTopics: topTopics,
      preferredKeywords,
      topicWeights,
      personaSummary: summaryStr,
      tasteSummary: summaryStr
    };
    userNewsDb.updatedAt = Date.now();
    saveUserNewsDb();
  }

  analyzeUserDbTimeout = null;
  syncUserDbFirestoreTimeout = null;
  function removeUserNewsInteraction(postId, action = 'like') {
    if (!postId || !Array.isArray(userNewsDb?.interactions)) return;
    userNewsDb.interactions = userNewsDb.interactions.filter(it => !(it.postId === postId && it.action === action));
    recomputeClientUserNewsProfile();
    clearTimeout(analyzeUserDbTimeout);
    analyzeUserDbTimeout = setTimeout(() => {
      window.analyzeUserNewsTasteWithAi(false);
    }, 1200);
  }

  async function recordUserNewsInteraction(post, action = 'read') {
    if (!post || !post.id) return;
    const categoryKey = getRigidNewsCategoryKey(post);
    // Strict Hotties (18+) isolation: never feed Hotties clicks/likes into general personalization
    if (categoryKey === 'hotties') return;

    const isNewsOrTech = Boolean(post.isAiNews || post.summarizedByAi || post.docType === 'ai_news' || post.tag === 'news');
    const topicTags = Array.isArray(post.topicTags) && post.topicTags.length > 0
      ? post.topicTags
      : detectClientTopicTags(post.title || '', post.body || '');
    const entities = extractClientPreferenceEntities(post.title || '', post.sourceName || post.alias || '');

    const entry = {
      postId: post.id,
      title: (post.title || (post.body || '').slice(0, 90)).slice(0, 140),
      sourceName: post.sourceName || post.alias || '',
      categoryKey,
      entities,
      topicTags,
      isNews: isNewsOrTech,
      action,
      ts: Date.now()
    };

    const existingList = Array.isArray(userNewsDb.interactions) ? userNewsDb.interactions : [];
    const filtered = existingList.filter(it => !(it.postId === post.id && it.action === action));
    filtered.push(entry);
    userNewsDb.interactions = filtered.slice(-60);

    // Instant local preference update (Zero Firebase writes!)
    recomputeClientUserNewsProfile();

    // Sync updated preferences to server's lightweight JSON profile store (debounced)
    clearTimeout(analyzeUserDbTimeout);
    analyzeUserDbTimeout = setTimeout(() => {
      window.analyzeUserNewsTasteWithAi(false);
    }, 1200);
  }

  // ── DELETE FLOW ─────────────────────────────────────────────────────────────
  window.deletePost = async function (id) {
    const post = findPostAnywhere(id);
    if (!post || !canCurrentUserDeletePost(post)) {
      showToast('Only the author or @Marvelist can delete this flow.');
      return;
    }

    if (pendingDeleteConfirmId !== id) {
      pendingDeleteConfirmId = id;
      if (pendingDeleteConfirmTimer) {
        clearTimeout(pendingDeleteConfirmTimer);
      }
      renderFeed();
      pendingDeleteConfirmTimer = setTimeout(() => {
        pendingDeleteConfirmTimer = null;
        if (pendingDeleteConfirmId === id) {
          pendingDeleteConfirmId = null;
          renderFeed();
        }
      }, 6000);
      return;
    }

    if (pendingDeleteConfirmTimer) {
      clearTimeout(pendingDeleteConfirmTimer);
      pendingDeleteConfirmTimer = null;
    }
    pendingDeleteConfirmId = null;

    const cardEl = document.getElementById(`card-${id}`);
    if (cardEl) {
      cardEl.classList.add('fm-card-exiting');
      await new Promise(r => setTimeout(r, 210));
    }

    const postBackup = { ...post };
    const relatedLikes = likesByPost[id] ? [...likesByPost[id]] : [];
    const relatedComments = commentsByPost[id] ? [...commentsByPost[id]] : [];
    const relatedPin = pinnedPostsMap[id] ? { ...pinnedPostsMap[id] } : null;
    const relatedReports = reportsByPost[id] ? [...reportsByPost[id]] : [];

    // Immediately persist tombstone & remove from local state/UI so deletes work cleanly even offline or on historical/local flows
    deletedPostIdsSet.add(id);
    saveDeletedPostIdsSet();
    removePostFromLocalCaches(id);
    renderAll();

    const isLocalOnly = String(id).startsWith('local_') || Boolean(post.isLocal);
    if (isLocalOnly) {
      showToast('Flow deleted.');
      return;
    }

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      showToast('Flow deleted from your board (offline cache).');
      return;
    }

    try {
      await deleteDoc(doc(db, "posts", id));
      await Promise.allSettled([
        ...relatedLikes.map(l => deleteDoc(doc(db, "posts", l.docId))),
        ...relatedComments.map(c => deleteDoc(doc(db, "posts", c.docId))),
        ...(relatedPin ? [deleteDoc(doc(db, "posts", relatedPin.docId))] : []),
        ...relatedReports.map(r => deleteDoc(doc(db, "posts", r.docId)))
      ]);
      showToast('Flow deleted.');
    } catch (e) {
      if (isQuotaError(e) || /network|offline|unavailable/i.test(String(e?.message || ''))) {
        if (isQuotaError(e)) markFirestoreQuotaExhausted();
        showToast('Flow deleted from your board.');
      } else {
        // Explicit permission error on remote delete: restore locally
        deletedPostIdsSet.delete(id);
        saveDeletedPostIdsSet();
        allPosts.unshift(postBackup);
        if (relatedLikes.length) likesByPost[id] = relatedLikes;
        if (relatedComments.length) commentsByPost[id] = relatedComments;
        if (relatedPin) pinnedPostsMap[id] = relatedPin;
        if (relatedReports.length) reportsByPost[id] = relatedReports;
        saveCachedBoardPosts(allPosts);
        renderAll();
        showToast('Could not delete — permission denied.');
      }
    }
  };

  // ── LIKE FLOW ───────────────────────────────────────────────────────────────
  function getCurrentActorKey() {
    return currentUser ? `user_${currentUser.usernameLower}` : guestToken;
  }

  function isNewsCardPost(post, postId = '') {
    return Boolean(
      (post && (post.isAiNews || post.summarizedByAi || post.docType === 'ai_news')) ||
      String(postId || post?.id || '').startsWith('__ainews__')
    );
  }

  function getPostLikesList(post) {
    const legacy = Array.isArray(post.likedBy) ? post.likedBy : [];
    const docLikes = (likesByPost[post.id] || []).map(l => l.actorKey);
    const localLike = (post && post.id && localLikedNewsSet.has(post.id)) ? [getCurrentActorKey()] : [];
    return Array.from(new Set([...legacy, ...docLikes, ...localLike]));
  }

  window.toggleLike = async function (postId) {
    const post = findPostAnywhere(postId);
    if (!post) return;

    const isNewsCard = isNewsCardPost(post, postId);
    if (!currentUser && !isNewsCard) {
      showToast('Please sign in to like flows!');
      openAuthModal('login');
      return;
    }

    const actorKey = getCurrentActorKey();
    const safeActorId = actorKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const likeDocId = `__like__${postId}__${safeActorId}`;
    const existingList = likesByPost[postId] ? [...likesByPost[postId]] : [];
    const existingLikeDoc = existingList.find(
      l => l.actorKey === actorKey || l.docId === likeDocId
    );
    const alreadyLiked = isNewsCard ? (localLikedNewsSet.has(postId) || Boolean(existingLikeDoc)) : Boolean(existingLikeDoc);
    const willBeLiked = !alreadyLiked;

    if (willBeLiked) {
      if (isNewsCard) {
        localLikedNewsSet.add(postId);
        saveLocalLikedNewsSet();
      }
      likesByPost[postId] = [
        ...existingList.filter(l => l.actorKey !== actorKey && l.docId !== likeDocId),
        { docId: likeDocId, actorKey, alias: (currentUser?.username || 'Reader').slice(0, 30) }
      ];
      recordUserNewsInteraction(post, 'like');
    } else {
      if (isNewsCard) {
        localLikedNewsSet.delete(postId);
        saveLocalLikedNewsSet();
        removeUserNewsInteraction(postId, 'like');
      }
      likesByPost[postId] = existingList.filter(
        l => l.actorKey !== actorKey && l.docId !== likeDocId
      );
    }

    // Seamless in-place update for the Like button & stats (no feed wipe/re-render)
    const likeBtn = document.getElementById(`like-btn-${postId}`);
    if (likeBtn) {
      const updatedLikes = getPostLikesList(post);
      const nextCount = updatedLikes.length;

      likeBtn.classList.toggle('liked', willBeLiked);
      likeBtn.classList.remove('like-burst-anim');
      void likeBtn.offsetWidth;
      likeBtn.classList.add('like-burst-anim');
      likeBtn.innerHTML = `
        <span class="like-heart-icon">${willBeLiked ? '♥' : '♡'}</span>
        <span>${nextCount > 0 ? nextCount : 'Like'}</span>
      `;
    }
    renderStats();

    // News likes stay local + personalize the user's news profile (Zero Firebase load!)
    if (isNewsCard) {
      if (willBeLiked) {
        const likedEntities = extractClientPreferenceEntities(post.title || '', post.sourceName || '');
        if (likedEntities.length > 0 && getRigidNewsCategoryKey(post) !== 'hotties') {
          showToast(`♥ Saved! We'll show you more ${likedEntities[0]} news.`);
        }
      }
      return;
    }

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      return;
    }

    try {
      if (existingLikeDoc) {
        await deleteDoc(doc(db, "posts", existingLikeDoc.docId));
      } else {
        await setDoc(doc(db, "posts", likeDocId), {
          title: null,
          body: 'like',
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'like',
          postId,
          actorKey
        });
      }
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
      } else {
        console.error(e);
        // Revert optimistic state if write failed for non-quota reason
        likesByPost[postId] = existingList;
        updateCardInteractionsInPlace(post);
        renderStats();
        showToast('Could not update like.');
      }
    }
  };

  // ── STAR / BOOKMARK FLOW (WITH PHONE STORAGE ARCHIVE) ───────────────────────
  function isPostStarredByCurrentUser(postId) {
    const actorKey = getCurrentActorKey();
    const legacyKey = currentUser ? `user:${currentUser.usernameLower}` : actorKey;
    const inRemote = (starsByPost[postId] || []).some(s => s.actorKey === actorKey || s.actorKey === legacyKey);
    return localStarredSet.has(postId) || Boolean(starredPostsArchiveMap[postId]) || inRemote;
  }

  window.toggleStarPost = async function (postId) {
    const actorKey = getCurrentActorKey();
    const legacyKey = currentUser ? `user:${currentUser.usernameLower}` : actorKey;
    const safeActorId = actorKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const starDocId = `__star__${postId}__${safeActorId}`;
    const existingStarDoc = (starsByPost[postId] || []).find(
      s => s.actorKey === actorKey || s.actorKey === legacyKey || s.docId === starDocId
    );
    const currentlyStarred = isPostStarredByCurrentUser(postId);
    const post = findPostAnywhere(postId);
    const isNewsCard = isNewsCardPost(post, postId);

    if (currentlyStarred) {
      localStarredSet.delete(postId);
      saveLocalStarredSet();
      removePostFromPhoneStorage(postId);
      if (isNewsCard) {
        removeUserNewsInteraction(postId, 'star');
      }
      if (starsByPost[postId]) {
        starsByPost[postId] = starsByPost[postId].filter(
          s => s.actorKey !== actorKey && s.actorKey !== legacyKey && s.docId !== starDocId
        );
      }
      showToast('Removed from Starred Flows & Phone Storage');
    } else {
      localStarredSet.add(postId);
      saveLocalStarredSet();
      if (post) {
        archivePostToPhoneStorage(post);
        recordUserNewsInteraction(post, 'star');
      }
      showToast('Saved to Starred Flows & Phone Storage ★');
    }

    renderSidePanelCounts();
    if (activeViewMode === 'starred') {
      renderFeed();
    } else {
      const btn = document.getElementById(`star-btn-${postId}`);
      if (btn) {
        const nowStarred = !currentlyStarred;
        btn.classList.toggle('starred', nowStarred);
        btn.innerHTML = nowStarred ? '★' : '☆';
        btn.title = nowStarred ? 'Unstar this flow' : 'Star this flow';
        btn.setAttribute('aria-label', nowStarred ? 'Unstar this flow' : 'Star this flow');
      }
    }

    // News stars stay saved locally in Phone Storage + personalize feed (Zero Firebase load!)
    if (isNewsCard) {
      return;
    }

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      return;
    }

    try {
      if (currentlyStarred) {
        if (existingStarDoc) {
          await deleteDoc(doc(db, "posts", existingStarDoc.docId));
        }
      } else {
        const archivedSnapshot = starredPostsArchiveMap[postId] || post || null;
        await setDoc(doc(db, "posts", starDocId), {
          title: null,
          body: 'star',
          tag: 'other',
          alias: (currentUser?.username || 'Reader').slice(0, 30),
          ts: serverTimestamp(),
          docType: 'star',
          postId,
          actorKey,
          archivedPostJson: archivedSnapshot ? JSON.stringify(archivedSnapshot).slice(0, 8500) : null
        });
      }
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
      } else {
        console.error(e);
      }
    }
  };

  // ── COMMENTS / NESTED REPLIES / COMMENT LIKES ───────────────────────────────

  function getPostCommentsList(post) {
    const legacy = Array.isArray(post.comments) ? post.comments : [];
    const live = commentsByPost[post.id] || [];
    return [...legacy, ...live];
  }

  function getCommentLikesList(commentDocId) {
    if (!commentDocId) return [];
    return (likesByPost[commentDocId] || []).map(l => l.actorKey);
  }

  window.toggleCommentLike = async function (commentDocId, postId) {
    if (!commentDocId) return;
    if (!currentUser) {
      showToast('Please sign in to like replies!');
      openAuthModal('login');
      return;
    }

    const actorKey = getCurrentActorKey();
    const safeActorId = actorKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const likeDocId = `__like__${commentDocId}__${safeActorId}`;
    const existingList = likesByPost[commentDocId] ? [...likesByPost[commentDocId]] : [];
    const existingLikeDoc = existingList.find(
      l => l.actorKey === actorKey || l.docId === likeDocId
    );
    const willBeLiked = !existingLikeDoc;

    if (willBeLiked) {
      likesByPost[commentDocId] = [
        ...existingList,
        { docId: likeDocId, actorKey, alias: currentUser.username.slice(0, 30) }
      ];
    } else {
      likesByPost[commentDocId] = existingList.filter(
        l => l.actorKey !== actorKey && l.docId !== likeDocId
      );
    }

    cardDomCache.delete(postId);
    const cLikeBtn = document.getElementById(`clike-btn-${commentDocId}`);
    if (cLikeBtn) {
      const count = getCommentLikesList(commentDocId).length;
      cLikeBtn.classList.toggle('liked', willBeLiked);
      cLikeBtn.innerHTML = `<span>${willBeLiked ? '♥' : '♡'}</span><span>${count > 0 ? count : 'Like'}</span>`;
    }

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      return;
    }

    try {
      if (existingLikeDoc) {
        await deleteDoc(doc(db, "posts", existingLikeDoc.docId));
      } else {
        await setDoc(doc(db, "posts", likeDocId), {
          title: null,
          body: 'like',
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'like',
          postId: commentDocId,
          actorKey
        });
      }
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
      } else {
        likesByPost[commentDocId] = existingList;
        const post = findPostAnywhere(postId);
        if (post) updateCardInteractionsInPlace(post);
      }
    }
  };

  window.startReplyToComment = function (postId, commentDocId, commentAuthor) {
    if (!postId) return;
    openCommentsSet.add(postId);
    const sec = document.getElementById(`comments-sec-${postId}`);
    if (sec) {
      sec.classList.add('open');
    } else {
      renderFeed();
    }

    if (commentDocId && commentAuthor) {
      activeReplyTargetByPost[postId] = {
        commentId: commentDocId,
        author: commentAuthor
      };
    } else {
      delete activeReplyTargetByPost[postId];
    }

    const banner = document.getElementById(`replying-banner-${postId}`);
    const bannerText = document.getElementById(`replying-banner-text-${postId}`);
    const inp = document.getElementById(`comment-input-${postId}`);
    if (banner && bannerText) {
      if (activeReplyTargetByPost[postId]) {
        bannerText.textContent = `↩ Replying to @${activeReplyTargetByPost[postId].author}`;
        banner.classList.add('active');
      } else {
        banner.classList.remove('active');
      }
    }
    if (inp) {
      inp.placeholder = activeReplyTargetByPost[postId]
        ? `Reply to @${activeReplyTargetByPost[postId].author}…`
        : (currentUser ? `Reply as @${currentUser.username}…` : 'Sign in to write a reply…');
      setTimeout(() => inp.focus(), 60);
    }
  };

  window.clearReplyToComment = function (postId) {
    delete activeReplyTargetByPost[postId];
    const banner = document.getElementById(`replying-banner-${postId}`);
    const inp = document.getElementById(`comment-input-${postId}`);
    if (banner) banner.classList.remove('active');
    if (inp) {
      inp.placeholder = currentUser
        ? `Reply as @${currentUser.username}…`
        : 'Sign in to write a reply…';
    }
  };

  window.toggleCommentsSection = function (postId) {
    const isNowOpen = !openCommentsSet.has(postId);
    if (isNowOpen) {
      openCommentsSet.add(postId);
    } else {
      openCommentsSet.delete(postId);
      delete activeReplyTargetByPost[postId];
    }
    cardDomCache.delete(postId);
    const sec = document.getElementById(`comments-sec-${postId}`);
    if (sec) {
      sec.classList.toggle('open', isNowOpen);
      if (isNowOpen) {
        setTimeout(() => {
          const inp = document.getElementById(`comment-input-${postId}`);
          if (inp) inp.focus();
        }, 120);
      }
    } else {
      renderFeed();
    }
  };

  window.submitComment = async function (postId) {
    if (!currentUser) {
      showToast('Please sign in with your username before replying!');
      openAuthModal('login');
      return;
    }

    const inp = document.getElementById(`comment-input-${postId}`);
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) {
      showToast('Write a reply first!');
      return;
    }

    const post = findPostAnywhere(postId);
    if (!post) return;

    const replyTarget = activeReplyTargetByPost[postId] || null;
    inp.disabled = true;
    const commentDocId = `__comment__${postId}__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      inp.disabled = false;
      showToast('Cloud quota temporarily reached — reply saved locally for this session.');
      if (!commentsByPost[postId]) commentsByPost[postId] = [];
      commentsByPost[postId].push({
        docId: commentDocId,
        id: commentDocId,
        postId,
        parentCommentId: replyTarget ? replyTarget.commentId : null,
        replyToAuthor: replyTarget ? replyTarget.author : null,
        author: currentUser.username,
        authorUsername: currentUser.usernameLower,
        authorAvatar: currentUser.avatar || '',
        authorBio: (usersDirectory[currentUser.usernameLower]?.bio ?? currentUser.bio ?? '').slice(0, 300),
        ownerToken: getCurrentActorKey(),
        text: text.slice(0, 600),
        createdAt: Date.now()
      });
      openCommentsSet.add(postId);
      if (replyTarget && replyTarget.author) {
        emitSocialActivity({ type: 'reply', targetUser: replyTarget.author, postId, channelSlug: resolvePostChannelSlug(post), text });
      } else if (post.authorUsername) {
        emitSocialActivity({ type: 'reply', targetUser: post.authorUsername, postId, channelSlug: resolvePostChannelSlug(post), text });
      }
      emitMentionActivities(text, postId, resolvePostChannelSlug(post));
      inp.value = '';
      window.clearReplyToComment(postId);
      cardDomCache.delete(postId);
      renderFeed();
      return;
    }

    try {
      await setDoc(doc(db, "posts", commentDocId), {
        title: null,
        body: text.slice(0, 600),
        tag: 'other',
        alias: currentUser.username.slice(0, 30),
        ts: serverTimestamp(),
        docType: 'comment',
        postId,
        parentCommentId: replyTarget ? replyTarget.commentId : null,
        replyToAuthor: replyTarget ? replyTarget.author : null,
        author: currentUser.username,
        authorUsername: currentUser.usernameLower,
        authorAvatar: currentUser.avatar || '',
        authorBio: (usersDirectory[currentUser.usernameLower]?.bio ?? currentUser.bio ?? '').slice(0, 300),
        ownerToken: getCurrentActorKey(),
        createdAt: Date.now()
      });

      if (replyTarget && replyTarget.author) {
        emitSocialActivity({ type: 'reply', targetUser: replyTarget.author, postId, channelSlug: resolvePostChannelSlug(post), text });
      }
      emitMentionActivities(text, postId, resolvePostChannelSlug(post));

      // Notify post author via Web Push & Activity Inbox
      if (post.authorUsername && post.authorUsername.toLowerCase() !== currentUser.usernameLower) {
        emitSocialActivity({ type: 'reply', targetUser: post.authorUsername, postId, channelSlug: resolvePostChannelSlug(post), text });
        fetch(`${getApiBaseOrigin()}/api/push-notify-reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            postId: postId,
            targetUsername: post.authorUsername,
            flowTitle: post.title || 'your flow',
            replier: currentUser.username,
            text: text.slice(0, 140)
          })
        }).catch(() => {});
      }

      openCommentsSet.add(postId);
      inp.value = '';
      window.clearReplyToComment(postId);
      cardDomCache.delete(postId);
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
        showToast('Cloud quota temporarily reached — please try again shortly.');
      } else {
        console.error(e);
        showToast('Could not post reply.');
      }
    } finally {
      inp.disabled = false;
    }
  };

  window.deleteComment = async function (postId, commentDocId) {
    if (!currentUser || !isDeveloperUser(currentUser.usernameLower)) {
      showToast('Only @Marvelist (Developer) can remove replies.');
      return;
    }
    const post = findPostAnywhere(postId);
    if (!post) return;

    const list = commentsByPost[postId] || [];
    const target = list.find(c => c.docId === commentDocId || c.id === commentDocId);
    if (!target) return;

    commentsByPost[postId] = (commentsByPost[postId] || []).filter(c => c.docId !== target.docId && c.id !== commentDocId);
    cardDomCache.delete(postId);
    renderFeed();

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      showToast('Reply removed locally.');
      return;
    }

    try {
      await deleteDoc(doc(db, "posts", target.docId));
      showToast('Reply removed by Developer.');
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
        showToast('Reply removed locally.');
      } else {
        showToast('Could not delete reply.');
      }
    }
  };

  // ── LIGHTBOX ────────────────────────────────────────────────────────────────
  window.openLightbox = function (src) {
    if (!src) return;
    document.getElementById('lightboxImg').src = src;
    openModalWithMotion('lightboxBackdrop');
  };

  window.closeLightbox = function () {
    closeModalWithMotion('lightboxBackdrop', () => {
      const img = document.getElementById('lightboxImg');
      if (img) img.src = '';
    });
  };

  // ── RENDER ──────────────────────────────────────────────────────────────────
  function renderAll() {
    renderSidePanelCounts();
    renderFilters();
    renderFeed();
    renderStats();
  }

  function getMyPosts() {
    if (!currentUser) return [];
    return allPosts.filter(p => isPostAuthoredByUser(p, currentUser));
  }

  function getStarredPosts() {
    const liveCombined = [...allPosts, ...getCombinedNewsColumnPosts()];
    const archivedList = Object.values(starredPostsArchiveMap || {});
    const merged = [...liveCombined, ...archivedList];
    const seen = new Set();
    const result = [];
    let archiveNeedsSave = false;

    for (const p of merged) {
      if (!p || !p.id || seen.has(p.id)) continue;
      if (isPostStarredByCurrentUser(p.id)) {
        seen.add(p.id);
        // Automatically ensure any starred live item is backed up in phone storage
        if (!starredPostsArchiveMap[p.id]) {
          starredPostsArchiveMap[p.id] = {
            ...p,
            savedInPhoneAt: Date.now()
          };
          archiveNeedsSave = true;
        }
        result.push({
          ...p,
          isSavedInPhoneStorage: true
        });
      }
    }

    if (archiveNeedsSave) {
      saveStarredPostsArchiveMap();
    }

    return result.sort((a, b) => {
      const aTime = a.savedInPhoneAt || getPostTimestampMs(a);
      const bTime = b.savedInPhoneAt || getPostTimestampMs(b);
      return bTime - aTime;
    });
  }

  function getRepliesToMyPosts() {
    if (!currentUser) return [];
    const myPosts = getMyPosts();
    const collected = [];
    myPosts.forEach(post => {
      const comments = getPostCommentsList(post);
      comments.forEach(c => {
        collected.push({
          comment: c,
          post
        });
      });
    });
    collected.sort((a, b) => (b.comment.createdAt || 0) - (a.comment.createdAt || 0));
    return collected;
  }

  // ── PAPER MESSAGES: WEB CRYPTO AES-256-GCM ENCRYPTION & WHATSAPP-STYLE CHAT ──

  function sanitizeUserKeyPart(u) {
    return String(u || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  }

  function getConversationPairKey(u1, u2) {
    const a = sanitizeUserKeyPart(u1);
    const b = sanitizeUserKeyPart(u2);
    return [a, b].sort().join('__');
  }

  async function getPairAesKey(u1, u2) {
    const pairKey = getConversationPairKey(u1, u2);
    if (pairCryptoKeyCache.has(pairKey)) {
      return pairCryptoKeyCache.get(pairKey);
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      enc.encode(`paperflow_e2ee_secret_v1::${pairKey}`),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const key = await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: enc.encode(`paperflow_pair_salt::${pairKey}`),
        iterations: 10000,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    pairCryptoKeyCache.set(pairKey, key);
    return key;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function encryptPaperMessage(plaintext, u1, u2) {
    const key = await getPairAesKey(u1, u2);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    return `E2EE1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
  }

  async function decryptPaperMessage(payload, u1, u2) {
    if (!payload || typeof payload !== 'string') return '';
    if (!payload.startsWith('E2EE1:')) return payload;
    try {
      const parts = payload.split(':');
      if (parts.length < 3) return '🔒 [Encrypted message]';
      const iv = base64ToBytes(parts[1]);
      const data = base64ToBytes(parts.slice(2).join(':'));
      const key = await getPairAesKey(u1, u2);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(plainBuf);
    } catch (e) {
      return '🔒 [Encrypted message]';
    }
  }

  function parsePmEnvelope(plain) {
    const s = String(plain || '');
    if (s.startsWith('PFMSG_V2:')) {
      try {
        const obj = JSON.parse(s.slice(9));
        if (obj && typeof obj === 'object') {
          return {
            text: String(obj.t || ''),
            reply: (obj.r && typeof obj.r === 'object') ? {
              docId: String(obj.r.id || ''),
              from: String(obj.r.from || ''),
              preview: String(obj.r.preview || '')
            } : null,
            img: (typeof obj.img === 'string' && /^data:image\/(jpeg|png|webp);base64,/i.test(obj.img)) ? obj.img : ''
          };
        }
      } catch (_) {}
    }
    return { text: s, reply: null, img: '' };
  }

  function encodePmEnvelope(text, replyObj, imgDataUrl) {
    const cleanText = String(text || '');
    const cleanImg = (typeof imgDataUrl === 'string' && /^data:image\/(jpeg|png|webp);base64,/i.test(imgDataUrl)) ? imgDataUrl : '';
    const hasReply = Boolean(replyObj && (replyObj.preview || replyObj.from));
    if (!hasReply && !cleanImg) return cleanText;
    const payload = { t: cleanText };
    if (hasReply) {
      payload.r = {
        id: String(replyObj.docId || ''),
        from: String(replyObj.from || ''),
        preview: String(replyObj.preview || '').slice(0, 120)
      };
    }
    if (cleanImg) payload.img = cleanImg;
    return 'PFMSG_V2:' + JSON.stringify(payload);
  }

  function pmMetaPreviewText(meta) {
    if (!meta) return '';
    if (meta.text && meta.text.trim()) return meta.text.trim();
    if (meta.img) return '📷 Encrypted photo';
    return '';
  }

  function queueDecryptPaperRecord(docId, encryptedStr, u1, u2, encryptedImgStr = '') {
    if (decryptedTextCache[docId] !== undefined && decryptedMetaCache[docId] !== undefined) return;
    decryptedTextCache[docId] = '🔒 Decrypting…';
    const textPromise = decryptPaperMessage(encryptedStr, u1, u2);
    const imgPromise = encryptedImgStr ? decryptPaperMessage(encryptedImgStr, u1, u2) : Promise.resolve('');
    Promise.all([textPromise, imgPromise]).then(([plain, plainImg]) => {
      const meta = parsePmEnvelope(plain);
      if (plainImg && /^data:image\/(jpeg|png|webp);base64,/i.test(plainImg)) {
        meta.img = plainImg;
      }
      decryptedMetaCache[docId] = meta;
      decryptedTextCache[docId] = pmMetaPreviewText(meta) || plain;
      if (activeViewMode === 'messages') {
        renderPaperMessagesUI();
      }
    });
  }

  function getMyConversationPeers() {
    if (!currentUser) return [];
    const me = currentUser.usernameLower;
    const peersMap = new Map();

    Object.values(msgRequestsByPair).forEach(req => {
      if (req.fromUser === me || req.toUser === me) {
        const peerLower = req.fromUser === me ? req.toUser : req.fromUser;
        const peerDisplay = req.fromUser === me ? req.toDisplay : req.fromDisplay;
        peersMap.set(peerLower, {
          usernameLower: peerLower,
          username: usersDirectory[peerLower]?.username || peerDisplay || peerLower,
          lastTs: req.updatedAt || 0
        });
      }
    });

    Object.values(paperMessagesByPair).forEach(list => {
      list.forEach(m => {
        if (m.fromUser === me || m.toUser === me) {
          const peerLower = m.fromUser === me ? m.toUser : m.fromUser;
          const peerDisplay = m.fromUser === me ? m.toDisplay : m.fromDisplay;
          const prev = peersMap.get(peerLower);
          const ts = m.createdAt || 0;
          if (!prev || ts > prev.lastTs) {
            peersMap.set(peerLower, {
              usernameLower: peerLower,
              username: usersDirectory[peerLower]?.username || peerDisplay || peerLower,
              lastTs: ts
            });
          }
        }
      });
    });

    return Array.from(peersMap.values()).sort((a, b) => {
      const ap = pmPinnedPeersSet.has(a.usernameLower) ? 1 : 0;
      const bp = pmPinnedPeersSet.has(b.usernameLower) ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.lastTs - a.lastTs;
    });
  }

  function getIncomingPendingRequestsForMe() {
    if (!currentUser) return [];
    const me = currentUser.usernameLower;
    return Object.values(msgRequestsByPair).filter(
      req => req.toUser === me && req.status === 'pending'
    );
  }

  function getAllPlatformUsersForDirectory() {
    const me = currentUser?.usernameLower || '';
    const list = Object.values(usersDirectory)
      .filter(u => u && u.usernameLower && u.usernameLower !== me)
      .sort((a, b) => a.username.localeCompare(b.username));
    return list;
  }

  function canDirectMessageWithoutRequest(peerLower) {
    if (!currentUser) return false;
    const pairKey = getConversationPairKey(currentUser.usernameLower, peerLower);
    const req = msgRequestsByPair[pairKey];
    if (req && req.status === 'blocked') return false;
    // Developer @Marvelist can message any user directly without a request,
    // and any conversation with @Marvelist is unlocked once initiated.
    if (isDeveloperUser(currentUser.usernameLower)) return true;
    if (req && req.status === 'accepted') return true;
    // Also if @Marvelist has already messaged this user, unlock reply immediately
    const msgs = paperMessagesByPair[pairKey] || [];
    if (isDeveloperUser(peerLower) && msgs.some(m => isDeveloperUser(m.fromUser))) {
      return true;
    }
    return false;
  }

  window.switchPmTab = function (tab) {
    if (tab === 'users' && (!currentUser || !isDeveloperUser(currentUser.usernameLower))) {
      activePmTab = 'chats';
    } else {
      activePmTab = tab;
    }
    renderPaperMessagesUI();
  };

  window.selectPmChatPeer = function (peerLower, peerDisplayName) {
    const cleanLower = String(peerLower || '').trim().toLowerCase().replace(/^@/, '');
    if (!cleanLower) return;
    if (!usersDirectory[cleanLower]) {
      usersDirectory[cleanLower] = {
        username: peerDisplayName || cleanLower,
        usernameLower: cleanLower,
        avatar: '',
        bio: ''
      };
    }
    activeChatPeerLower = cleanLower;
    isPmChatMenuOpen = false;
    window.__pmForceScrollBottom = true;
    document.getElementById('paperMessagesShell')?.classList.add('mobile-chat-open');
    renderPaperMessagesUI();
    setTimeout(() => {
      const area = document.getElementById('pmMessagesScrollArea');
      if (area) area.scrollTop = area.scrollHeight;
    }, 40);
  };

  window.closeMobilePmChat = function () {
    isPmChatMenuOpen = false;
    document.getElementById('paperMessagesShell')?.classList.remove('mobile-chat-open');
  };

  window.togglePmChatMenu = function (e) {
    if (e) e.stopPropagation();
    isPmChatMenuOpen = !isPmChatMenuOpen;
    const menu = document.getElementById('pmChatHeaderDropdown');
    if (menu) menu.classList.toggle('open', isPmChatMenuOpen);
  };

  window.toggleBlockPaperChat = async function (peerLower) {
    if (!currentUser || !peerLower) return;
    isPmChatMenuOpen = false;
    const me = currentUser.usernameLower;
    const peerEntry = usersDirectory[peerLower] || { username: peerLower, usernameLower: peerLower };
    const pairKey = getConversationPairKey(me, peerLower);
    const reqDocId = `__msgreq__${pairKey}`;
    const existingReq = msgRequestsByPair[pairKey];
    const currentlyBlocked = existingReq && existingReq.status === 'blocked';

    try {
      if (existingReq) {
        await deleteDoc(doc(db, "posts", existingReq.docId || reqDocId));
      }

      if (currentlyBlocked) {
        // Unblock: if there were messages before, restore to 'accepted', otherwise leave cleared
        const priorMsgs = paperMessagesByPair[pairKey] || [];
        if (priorMsgs.length > 0) {
          await setDoc(doc(db, "posts", reqDocId), {
            title: null,
            body: existingReq.encryptedNote || 'accepted',
            tag: 'other',
            alias: currentUser.username.slice(0, 30),
            ts: serverTimestamp(),
            docType: 'msg_request',
            pairKey,
            fromUser: existingReq.fromUser || me,
            fromDisplay: existingReq.fromDisplay || currentUser.username,
            toUser: existingReq.toUser || peerLower,
            toDisplay: existingReq.toDisplay || peerEntry.username || peerLower,
            status: 'accepted',
            blockedBy: null,
            updatedAt: Date.now()
          });
        }
        showToast(`Unblocked @${peerEntry.username || peerLower}.`);
      } else {
        await setDoc(doc(db, "posts", reqDocId), {
          title: null,
          body: existingReq?.encryptedNote || 'blocked',
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'msg_request',
          pairKey,
          fromUser: existingReq?.fromUser || me,
          fromDisplay: existingReq?.fromDisplay || currentUser.username,
          toUser: existingReq?.toUser || peerLower,
          toDisplay: existingReq?.toDisplay || peerEntry.username || peerLower,
          status: 'blocked',
          blockedBy: me,
          updatedAt: Date.now()
        });
        showToast(`Blocked @${peerEntry.username || peerLower} in Paper Messages.`);
      }
    } catch (e) {
      console.error(e);
      showToast('Could not update block status.');
    }
  };

  window.sendPaperMessageRequest = async function (peerLower) {
    if (!currentUser) return;
    const inp = document.getElementById('pmRequestNoteInput');
    if (!inp) return;
    const note = inp.value.trim();
    if (!note) {
      showToast('Write a short request message first!');
      return;
    }
    if (note.length > 180) {
      showToast('Keep your request message under 180 characters.');
      return;
    }

    inp.disabled = true;
    const me = currentUser.usernameLower;
    const peerEntry = usersDirectory[peerLower] || { username: peerLower, usernameLower: peerLower };
    const pairKey = getConversationPairKey(me, peerLower);
    const reqDocId = `__msgreq__${pairKey}`;
    const msgDocId = `__pm__${pairKey}__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    try {
      const encrypted = await encryptPaperMessage(note, me, peerLower);
      decryptedTextCache[reqDocId] = note;
      decryptedTextCache[msgDocId] = note;

      if (msgRequestsByPair[pairKey]) {
        await deleteDoc(doc(db, "posts", reqDocId));
      }

      await setDoc(doc(db, "posts", reqDocId), {
        title: null,
        body: encrypted,
        tag: 'other',
        alias: currentUser.username.slice(0, 30),
        ts: serverTimestamp(),
        docType: 'msg_request',
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        status: 'pending',
        updatedAt: Date.now()
      });

      await setDoc(doc(db, "posts", msgDocId), {
        title: null,
        body: encrypted,
        tag: 'other',
        alias: currentUser.username.slice(0, 30),
        ts: serverTimestamp(),
        docType: 'paper_msg',
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        isRequestNote: true,
        createdAt: Date.now()
      });

      if (!paperMessagesByPair[pairKey]) paperMessagesByPair[pairKey] = [];
      paperMessagesByPair[pairKey].push({
        docId: msgDocId,
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        encryptedBody: encrypted,
        isRequestNote: true,
        createdAt: Date.now()
      });
      msgRequestsByPair[pairKey] = {
        docId: reqDocId,
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        status: 'pending',
        encryptedNote: encrypted,
        updatedAt: Date.now()
      };
      window.__pmForceScrollBottom = true;
      renderPaperMessagesUI();
      setTimeout(() => {
        const area = document.getElementById('pmMessagesScrollArea');
        if (area) area.scrollTop = area.scrollHeight;
      }, 40);

      showToast(`Encrypted message request sent to @${peerEntry.username || peerLower}!`);
    } catch (e) {
      console.error(e);
      showToast('Could not send message request.');
      inp.disabled = false;
    }
  };

  window.respondToPaperMessageRequest = async function (pairKey, decision) {
    if (!currentUser) return;
    const req = msgRequestsByPair[pairKey];
    if (!req) return;
    const reqRef = doc(db, "posts", req.docId);

    try {
      await deleteDoc(reqRef);
      if (decision === 'accept') {
        await setDoc(reqRef, {
          title: null,
          body: req.encryptedNote || 'accepted',
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'msg_request',
          pairKey: req.pairKey,
          fromUser: req.fromUser,
          fromDisplay: req.fromDisplay,
          toUser: req.toUser,
          toDisplay: req.toDisplay,
          status: 'accepted',
          updatedAt: Date.now()
        });
        showToast(`Request accepted! You can now chat with @${req.fromDisplay}.`);
      } else {
        showToast('Message request declined.');
      }
    } catch (e) {
      console.error(e);
      showToast('Could not update request.');
    }
  };

  window.sendEncryptedChatMessage = async function (peerLower) {
    if (!currentUser || !peerLower) return;
    const inp = document.getElementById('pmMessageInput');
    if (!inp) return;
    const text = inp.value.trim();
    const editing = activePmEditTarget;
    const imgToSend = editing ? '' : pendingPmPhotoData;
    const replyToSend = editing ? null : activePmReplyTarget;

    if (!text && !imgToSend) return;

    if (!canDirectMessageWithoutRequest(peerLower)) {
      showToast('Please send or accept a message request first.');
      return;
    }

    const me = currentUser.usernameLower;
    const peerEntry = usersDirectory[peerLower] || { username: peerLower, usernameLower: peerLower };
    const pairKey = getConversationPairKey(me, peerLower);

    // Edit existing sent message
    if (editing && editing.docId) {
      const targetMsg = (paperMessagesByPair[pairKey] || []).find(m => m.docId === editing.docId && m.fromUser === me);
      if (!targetMsg) {
        activePmEditTarget = null;
        renderPaperMessagesUI();
        return;
      }
      const prevMeta = decryptedMetaCache[editing.docId] || { text: '', reply: null, img: '' };
      const nextMeta = { text, reply: prevMeta.reply, img: prevMeta.img };
      const textEnvelope = encodePmEnvelope(nextMeta.text, nextMeta.reply, '');
      const editedAt = Date.now();
      inp.value = '';
      activePmEditTarget = null;
      try {
        const encryptedText = await encryptPaperMessage(textEnvelope, me, peerLower);
        const encryptedImg = nextMeta.img
          ? (targetMsg.encryptedImage || await encryptPaperMessage(nextMeta.img, me, peerLower))
          : '';
        decryptedMetaCache[editing.docId] = nextMeta;
        decryptedTextCache[editing.docId] = pmMetaPreviewText(nextMeta);
        targetMsg.encryptedBody = encryptedText;
        targetMsg.encryptedImage = encryptedImg;
        targetMsg.editedAt = editedAt;
        await setDoc(doc(db, "posts", editing.docId), {
          title: null,
          body: encryptedText.slice(0, 5000),
          imageUrl: encryptedImg || null,
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'paper_msg',
          pairKey,
          fromUser: me,
          fromDisplay: currentUser.username,
          toUser: peerLower,
          toDisplay: peerEntry.username || peerLower,
          isRequestNote: Boolean(targetMsg.isRequestNote),
          editedAt,
          createdAt: targetMsg.createdAt || editedAt
        });
        emitPmTypingState(peerLower, false);
        renderPaperMessagesUI();
        showToast('Message edited');
      } catch (e) {
        logStructuredFirestoreError(e, 'update', `posts/${editing.docId}`);
        showToast('Could not edit message.');
      }
      return;
    }

    inp.value = '';
    activePmReplyTarget = null;
    pendingPmPhotoData = '';
    const msgDocId = sanitizeFirestoreDocId(`__pm__${pairKey}__${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`);

    try {
      const nextMeta = { text, reply: replyToSend, img: imgToSend };
      const textEnvelope = encodePmEnvelope(text, replyToSend, '');
      const encryptedText = await encryptPaperMessage(textEnvelope, me, peerLower);
      const encryptedImg = imgToSend ? await encryptPaperMessage(imgToSend, me, peerLower) : '';
      decryptedMetaCache[msgDocId] = nextMeta;
      decryptedTextCache[msgDocId] = pmMetaPreviewText(nextMeta);

      // If @Marvelist messages someone without a request doc yet, mark conversation accepted
      if (isDeveloperUser(me) && (!msgRequestsByPair[pairKey] || msgRequestsByPair[pairKey].status !== 'accepted')) {
        const reqDocId = sanitizeFirestoreDocId(`__msgreq__${pairKey}`);
        if (msgRequestsByPair[pairKey]) {
          await deleteDoc(doc(db, "posts", reqDocId));
        }
        await setDoc(doc(db, "posts", reqDocId), {
          title: null,
          body: encryptedText.slice(0, 5000),
          tag: 'other',
          alias: currentUser.username.slice(0, 30),
          ts: serverTimestamp(),
          docType: 'msg_request',
          pairKey,
          fromUser: me,
          fromDisplay: currentUser.username,
          toUser: peerLower,
          toDisplay: peerEntry.username || peerLower,
          status: 'accepted',
          updatedAt: Date.now()
        });
      }

      const nowMs = Date.now();
      await setDoc(doc(db, "posts", msgDocId), {
        title: null,
        body: encryptedText.slice(0, 5000),
        imageUrl: encryptedImg || null,
        tag: 'other',
        alias: currentUser.username.slice(0, 30),
        ts: serverTimestamp(),
        docType: 'paper_msg',
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        isRequestNote: false,
        createdAt: nowMs
      });

      if (!paperMessagesByPair[pairKey]) paperMessagesByPair[pairKey] = [];
      paperMessagesByPair[pairKey].push({
        docId: msgDocId,
        pairKey,
        fromUser: me,
        fromDisplay: currentUser.username,
        toUser: peerLower,
        toDisplay: peerEntry.username || peerLower,
        encryptedBody: encryptedText,
        encryptedImage: encryptedImg,
        isRequestNote: false,
        editedAt: 0,
        createdAt: nowMs
      });

      // Clear typing indicator immediately on send
      emitPmTypingState(peerLower, false);

      window.__pmForceScrollBottom = true;
      renderPaperMessagesUI();
      setTimeout(() => {
        const area = document.getElementById('pmMessagesScrollArea');
        if (area) area.scrollTop = area.scrollHeight;
      }, 40);
    } catch (e) {
      console.error(e);
      showToast('Failed to send encrypted message.');
    }
  };

  // ── v1.1.0: PAPER MESSAGES ACTIONS (REACT, REPLY, EDIT, UNSEND, PHOTO, PIN, SEARCH) ──
  window.togglePinPmChat = function (peerLower, e) {
    if (e) e.stopPropagation();
    const clean = String(peerLower || '').trim().toLowerCase();
    if (!clean) return;
    if (pmPinnedPeersSet.has(clean)) {
      pmPinnedPeersSet.delete(clean);
      showToast(`Unpinned @${clean}`);
    } else {
      pmPinnedPeersSet.add(clean);
      showToast(`Pinned @${clean}`);
    }
    const arr = Array.from(pmPinnedPeersSet);
    try { localStorage.setItem('paperflow_pm_pins_v1', JSON.stringify(arr)); } catch (_) {}
    if (currentUser && currentUser.usernameLower) {
      const me = currentUser.usernameLower;
      safeFirestoreSet(`__pmpins__${sanitizeFirestoreDocSegment(me, 32)}`, {
        docType: 'pm_pins',
        userLower: me,
        peers: arr.slice(0, 30),
        updatedAt: Date.now()
      });
    }
    renderPaperMessagesUI();
  };

  window.togglePmReactionPicker = function (docId, e) {
    if (e) e.stopPropagation();
    openPmReactionPickerDocId = (openPmReactionPickerDocId === docId) ? null : docId;
    pendingPmUnsendDocId = null;
    renderPaperMessagesUI();
  };

  window.togglePmReaction = async function (msgDocId, emoji, e) {
    if (e) e.stopPropagation();
    if (!currentUser || !currentUser.usernameLower || !msgDocId) return;
    const me = currentUser.usernameLower;
    const reactDocId = `__pmreact__${sanitizeFirestoreDocSegment(msgDocId, 48)}__${sanitizeFirestoreDocSegment(me, 24)}`;
    const existing = pmReactionsByMsg[msgDocId]?.[me] || '';
    const removing = existing === emoji;
    if (!pmReactionsByMsg[msgDocId]) pmReactionsByMsg[msgDocId] = {};
    if (removing) {
      delete pmReactionsByMsg[msgDocId][me];
    } else {
      pmReactionsByMsg[msgDocId][me] = emoji;
    }
    openPmReactionPickerDocId = null;
    renderPaperMessagesUI();
    try {
      if (removing) {
        await safeFirestoreDelete(reactDocId);
      } else {
        await safeFirestoreSet(reactDocId, {
          docType: 'pm_reaction',
          msgDocId,
          userLower: me,
          emoji: String(emoji).slice(0, 8),
          updatedAt: Date.now()
        });
      }
    } catch (_) {}
  };

  window.startPmReply = function (docId, e) {
    if (e) e.stopPropagation();
    if (!currentUser || !activeChatPeerLower) return;
    const pk = getConversationPairKey(currentUser.usernameLower, activeChatPeerLower);
    const msg = (paperMessagesByPair[pk] || []).find(m => m.docId === docId);
    if (!msg) return;
    const meta = decryptedMetaCache[docId] || { text: decryptedTextCache[docId] || '', img: '' };
    const preview = pmMetaPreviewText(meta).slice(0, 120) || 'Encrypted message';
    activePmEditTarget = null;
    activePmReplyTarget = {
      docId,
      from: msg.fromDisplay || msg.fromUser,
      preview
    };
    openPmReactionPickerDocId = null;
    renderPaperMessagesUI();
    document.getElementById('pmMessageInput')?.focus();
  };

  window.cancelPmReply = function () {
    activePmReplyTarget = null;
    renderPaperMessagesUI();
  };

  window.startPmEdit = function (docId, e) {
    if (e) e.stopPropagation();
    if (!currentUser || !activeChatPeerLower) return;
    const me = currentUser.usernameLower;
    const pk = getConversationPairKey(me, activeChatPeerLower);
    const msg = (paperMessagesByPair[pk] || []).find(m => m.docId === docId && m.fromUser === me);
    if (!msg) return;
    const meta = decryptedMetaCache[docId] || { text: decryptedTextCache[docId] || '' };
    activePmReplyTarget = null;
    pendingPmPhotoData = '';
    activePmEditTarget = { docId, peerLower: activeChatPeerLower };
    openPmReactionPickerDocId = null;
    renderPaperMessagesUI();
    const inp = document.getElementById('pmMessageInput');
    if (inp) {
      inp.value = meta.text || '';
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (_) {}
    }
  };

  window.cancelPmEdit = function () {
    activePmEditTarget = null;
    const inp = document.getElementById('pmMessageInput');
    if (inp) inp.value = '';
    renderPaperMessagesUI();
  };

  window.requestPmUnsend = function (docId, e) {
    if (e) e.stopPropagation();
    pendingPmUnsendDocId = (pendingPmUnsendDocId === docId) ? null : docId;
    openPmReactionPickerDocId = null;
    renderPaperMessagesUI();
  };

  window.cancelPmUnsend = function (e) {
    if (e) e.stopPropagation();
    pendingPmUnsendDocId = null;
    renderPaperMessagesUI();
  };

  window.confirmPmUnsend = async function (docId, e) {
    if (e) e.stopPropagation();
    if (!currentUser || !activeChatPeerLower || !docId) return;
    const me = currentUser.usernameLower;
    const pk = getConversationPairKey(me, activeChatPeerLower);
    pendingPmUnsendDocId = null;
    if (paperMessagesByPair[pk]) {
      paperMessagesByPair[pk] = paperMessagesByPair[pk].filter(m => !(m.docId === docId && m.fromUser === me));
    }
    delete decryptedTextCache[docId];
    delete decryptedMetaCache[docId];
    delete pmReactionsByMsg[docId];
    renderPaperMessagesUI();
    try {
      await deleteDoc(doc(db, "posts", docId));
      showToast('Message unsent');
    } catch (_) {
      showToast('Could not unsend message');
    }
  };

  window.scrollToPmMessage = function (docId, e) {
    if (e) e.stopPropagation();
    if (!docId) return;
    const row = document.getElementById(`pm-row-${docId}`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('pm-row-flash');
    void row.offsetWidth;
    row.classList.add('pm-row-flash');
    setTimeout(() => row.classList.remove('pm-row-flash'), 1200);
  };

  window.handlePmPhotoSelect = async function (ev) {
    const file = ev?.target?.files?.[0];
    if (!file) return;
    if (ev.target) ev.target.value = '';
    if (!file.type.startsWith('image/')) {
      showToast('Please select an image file');
      return;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = dataUrl;
      });
      const maxDim = 900;
      let w = img.width || 600;
      let h = img.height || 600;
      if (w > maxDim || h > maxDim) {
        const scale = Math.min(maxDim / w, maxDim / h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      let out = '';
      for (const q of [0.78, 0.62, 0.48, 0.36]) {
        out = canvas.toDataURL('image/jpeg', q);
        if (out.length <= 240000) break; // ~180KB binary
      }
      if (out.length > 360000) {
        showToast('Photo is too large to encrypt inside a chat message');
        return;
      }
      pendingPmPhotoData = out;
      activePmEditTarget = null;
      renderPaperMessagesUI();
      showToast('Photo attached & ready to encrypt');
    } catch (_) {
      showToast('Could not process photo');
    }
  };

  window.clearPendingPmPhoto = function () {
    pendingPmPhotoData = '';
    renderPaperMessagesUI();
  };

  window.togglePmThreadSearch = function (e) {
    if (e) e.stopPropagation();
    isPmThreadSearchOpen = !isPmThreadSearchOpen;
    if (!isPmThreadSearchOpen) activePmThreadSearch = '';
    renderPaperMessagesUI();
    if (isPmThreadSearchOpen) {
      setTimeout(() => document.getElementById('pmThreadSearchInput')?.focus(), 20);
    }
  };

  window.handlePmThreadSearch = function (val) {
    activePmThreadSearch = String(val || '');
    renderPaperMessagesUI();
    const inp = document.getElementById('pmThreadSearchInput');
    if (inp) {
      inp.focus();
      try { const l = inp.value.length; inp.setSelectionRange(l, l); } catch (_) {}
    }
  };

  function emitPmTypingState(peerLower, isTyping) {
    if (!currentUser || !currentUser.usernameLower || !peerLower) return;
    const me = currentUser.usernameLower;
    const pairKey = getConversationPairKey(me, peerLower);
    const now = Date.now();
    if (isTyping && now - _pmLastTypingEmitAt < 2400) return;
    _pmLastTypingEmitAt = isTyping ? now : 0;
    const docId = `__pmtyping__${pairKey}__${sanitizeFirestoreDocSegment(me, 32)}`;
    safeFirestoreSet(docId, {
      docType: 'pm_typing',
      pairKey,
      userLower: me,
      isTyping: Boolean(isTyping),
      updatedAt: now
    });
  }

  window.handlePmComposerTyping = function (peerLower, val) {
    const hasText = Boolean(String(val || '').trim());
    if (_pmTypingClearTimer) clearTimeout(_pmTypingClearTimer);
    if (hasText) {
      emitPmTypingState(peerLower, true);
      _pmTypingClearTimer = setTimeout(() => {
        emitPmTypingState(peerLower, false);
      }, 3800);
    } else {
      emitPmTypingState(peerLower, false);
    }
  };

  function markPmThreadSeen(pairKey, peerLower, messages) {
    if (!currentUser || !currentUser.usernameLower || !pairKey || !Array.isArray(messages) || !messages.length) return;
    const me = currentUser.usernameLower;
    let latestIncoming = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].fromUser === peerLower) {
        latestIncoming = Math.max(latestIncoming, Number(messages[i].createdAt) || 0);
        break;
      }
    }
    if (!latestIncoming) return;
    const already = Math.max(
      Number(pmReceiptsByPair[pairKey]?.[me] || 0),
      Number(_pmLastReadSentByPair[pairKey] || 0)
    );
    if (latestIncoming <= already) return;
    _pmLastReadSentByPair[pairKey] = latestIncoming;
    if (!pmReceiptsByPair[pairKey]) pmReceiptsByPair[pairKey] = {};
    pmReceiptsByPair[pairKey][me] = latestIncoming;
    const docId = `__pmread__${pairKey}__${sanitizeFirestoreDocSegment(me, 32)}`;
    safeFirestoreSet(docId, {
      docType: 'pm_receipt',
      pairKey,
      userLower: me,
      lastReadAt: latestIncoming,
      updatedAt: Date.now()
    });
  }

  window.handleInlineNewsSearch = function (val) {
    inlineNewsSearch = String(val || '');
    const feedEl = document.getElementById('feed');
    if (feedEl) feedEl.dataset.feedSignature = '';
    renderFeed();
    const inp = document.getElementById('inlineNewsSearchInput');
    if (inp) { inp.focus(); const len = inp.value.length; try { inp.setSelectionRange(len, len); } catch (_) {} }
  };

  window.handleInlineBookmarkSearch = function (val) {
    inlineBookmarkSearch = String(val || '');
    const feedEl = document.getElementById('feed');
    if (feedEl) feedEl.dataset.feedSignature = '';
    renderFeed();
    const inp = document.getElementById('inlineBookmarkSearchInput');
    if (inp) { inp.focus(); const len = inp.value.length; try { inp.setSelectionRange(len, len); } catch (_) {} }
  };

  function buildTrendingLeaderboardHTML() {
    const chItems = [...(publicChannelsList || [])]
      .map(ch => ({
        slug: String(ch.slug || ''),
        name: String(ch.name || ch.slug || ''),
        icon: String(ch.icon || '✦'),
        accent: String(ch.accent || '#c84b2f'),
        members: Number(ch.memberCount) || 0,
        posts: getPostsForPublicChannel(ch.slug).length
      }))
      .sort((a, b) => (b.posts * 12 + b.members) - (a.posts * 12 + a.members))
      .slice(0, 5);

    const creatorSet = new Set();
    (allPosts || []).forEach(p => {
      if (p && !p.isAiNews && p.authorUsername) creatorSet.add(String(p.authorUsername).toLowerCase());
    });
    Object.keys(usersDirectory || {}).forEach(u => { if (u) creatorSet.add(u); });
    const crItems = Array.from(creatorSet).map(uLower => {
      const stats = computeUserKarmaAndStats(uLower);
      const dir = usersDirectory[uLower] || {};
      return {
        username: dir.username || uLower,
        usernameLower: uLower,
        karma: stats.karma,
        flows: stats.flows,
        followers: Number(creatorFollowerCountsMap[uLower] || 0),
        verified: Boolean(verifiedUsersMap[uLower]),
        isDev: isDeveloperUser(uLower)
      };
    }).filter(c => c.karma > 0 || c.flows > 0)
      .sort((a, b) => b.karma - a.karma)
      .slice(0, 5);

    if (_pfWasm) {
      const w = pfWasmCall('leaderboard_html', JSON.stringify({ channels: chItems, creators: crItems }));
      if (w) return w;
    }
    return '';
  }

  window.renderPaperMessagesUI = function () {
    const shell = document.getElementById('paperMessagesShell');
    if (!shell || !currentUser) return;

    const me = currentUser.usernameLower;
    const isDev = isDeveloperUser(me);
    if (!isDev && activePmTab === 'users') {
      activePmTab = 'chats';
    }

    const selfHeader = document.getElementById('pmSidebarHeader');
    const tabsBar = document.getElementById('pmTabsBar');
    const listEl = document.getElementById('pmSidebarList');
    const mainEl = document.getElementById('pmMainPane');
    const searchInputEl = document.getElementById('pmSearchInput');
    if (searchInputEl) {
      searchInputEl.placeholder = isDev
        ? 'Search @username or filter all users…'
        : 'Search exact @username to message…';
    }
    const searchVal = (searchInputEl?.value || '').trim().toLowerCase().replace(/^@/, '');

    // 1. Constant Username Sidebar Header with Small Back Arrow at Top
    const myAv = renderAvatarHTML(currentUser.username, currentUser.avatar || '', '', isDev);
    selfHeader.innerHTML = `
      <div class="pm-self-identity">
        <button type="button" class="pm-exit-back-btn" onclick="switchViewMode('board')" title="Back to Flow Board" aria-label="Back to Flow Board">←</button>
        ${myAv}
        <div class="pm-self-meta">
          <div class="pm-self-title">
            <span>@${esc(currentUser.username)}</span>
            ${isDev ? `<span class="dev-badge">⚡ Dev</span>` : ''}
          </div>
          <div class="pm-self-sub">🔒 Paper Messages · Constant ID</div>
        </div>
      </div>
      ${isDev ? `<button type="button" class="btn-small" style="color:#fff;border-color:rgba(255,255,255,0.35);font-size:0.6rem;padding:3px 9px;" onclick="switchPmTab('users')" title="All Users Directory">⚡ All Users</button>` : ''}
    `;

    // 2. Sidebar Tabs (All Users tab is ONLY visible to @Marvelist)
    const incomingReqs = getIncomingPendingRequestsForMe();
    const allUsersList = getAllPlatformUsersForDirectory();
    const chatsList = getMyConversationPeers();

    tabsBar.innerHTML = `
      <button type="button" class="pm-tab-btn ${activePmTab === 'chats' ? 'active' : ''}" onclick="switchPmTab('chats')">
        <span>💬 Chats</span>
        ${chatsList.length > 0 ? `<span class="pm-tab-badge">${chatsList.length}</span>` : ''}
      </button>
      <button type="button" class="pm-tab-btn ${activePmTab === 'requests' ? 'active' : ''}" onclick="switchPmTab('requests')">
        <span>📩 Requests</span>
        ${incomingReqs.length > 0 ? `<span class="pm-tab-badge">${incomingReqs.length}</span>` : ''}
      </button>
      ${isDev ? `
      <button type="button" class="pm-tab-btn ${activePmTab === 'users' ? 'active' : ''}" onclick="switchPmTab('users')">
        <span>⚡ All Users</span>
        <span class="pm-tab-badge">${allUsersList.length}</span>
      </button>` : ''}
    `;

    // 3. Sidebar List Rendering
    listEl.innerHTML = '';

    // Exact-username match lookup in search box (works for both normal users and @Marvelist)
    if (searchVal && searchVal !== me) {
      const exactUser = usersDirectory[searchVal];
      const alreadyInChats = chatsList.some(c => c.usernameLower === searchVal);
      if (exactUser && (!alreadyInChats || activePmTab !== 'chats')) {
        const customBtn = document.createElement('div');
        customBtn.className = 'pm-list-item';
        customBtn.onclick = () => selectPmChatPeer(exactUser.usernameLower, exactUser.username);
        customBtn.innerHTML = `
          ${renderAvatarHTML(exactUser.username, exactUser.avatar || '', '', isDeveloperUser(exactUser.usernameLower))}
          <div class="pm-item-info">
            <div class="pm-item-top">
              <span class="pm-item-name">@${esc(exactUser.username)}</span>
              <span class="pm-status-tag ${isDev ? 'direct-dev' : 'pending'}">${isDev ? 'Direct Chat' : 'Exact Match'}</span>
            </div>
            <div class="pm-item-preview">Click to message @${esc(exactUser.username)}</div>
          </div>
        `;
        listEl.appendChild(customBtn);
      } else if (!exactUser && /^[a-z0-9_.-]{3,24}$/.test(searchVal)) {
        const customBtn = document.createElement('div');
        customBtn.className = 'pm-list-item';
        customBtn.onclick = () => selectPmChatPeer(searchVal, searchVal);
        customBtn.innerHTML = `
          ${renderAvatarHTML(searchVal, '', '', isDeveloperUser(searchVal))}
          <div class="pm-item-info">
            <div class="pm-item-top">
              <span class="pm-item-name">@${esc(searchVal)}</span>
              <span class="pm-status-tag ${isDev ? 'direct-dev' : 'pending'}">${isDev ? 'Direct Chat' : 'Send Request'}</span>
            </div>
            <div class="pm-item-preview">Message exact username @${esc(searchVal)}</div>
          </div>
        `;
        listEl.appendChild(customBtn);
      }
    }

    if (activePmTab === 'chats') {
      const filteredChats = chatsList.filter(c =>
        !searchVal || c.usernameLower === searchVal || (isDev && c.usernameLower.includes(searchVal))
      );

      if (filteredChats.length === 0 && !searchVal) {
        const emptyDiv = document.createElement('div');
        emptyDiv.style.cssText = 'padding: 2rem 1rem; text-align: center; font-family: var(--mono); font-size: 0.68rem; color: var(--ink-muted); line-height: 1.6;';
        emptyDiv.innerHTML = isDev
          ? `No active chats yet.<br><button type="button" class="btn-small" style="margin-top:0.6rem;" onclick="switchPmTab('users')">⚡ Open All Users (${allUsersList.length}) →</button>`
          : `No active chats yet.<br>Click any user's profile on the Flow Board or type their <strong>exact @username</strong> in the search box above to send a request.`;
        listEl.appendChild(emptyDiv);
      } else {
        filteredChats.forEach(peer => {
          const pk = getConversationPairKey(me, peer.usernameLower);
          const msgs = paperMessagesByPair[pk] || [];
          const req = msgRequestsByPair[pk];
          const lastMsg = msgs[msgs.length - 1];
          const peerDir = usersDirectory[peer.usernameLower] || peer;
          const peerIsDev = isDeveloperUser(peer.usernameLower);
          const previewText = (req && req.status === 'blocked')
            ? '🚫 Conversation blocked'
            : (lastMsg
                ? (decryptedTextCache[lastMsg.docId] || '🔒 Encrypted message')
                : (req ? (decryptedTextCache[req.docId] || '🔒 Message request') : 'Start encrypted chat'));
          const timeStr = lastMsg?.createdAt ? formatTime(new Date(lastMsg.createdAt)) : '';

          let statusBadge = '';
          if (req && req.status === 'blocked') {
            statusBadge = `<span class="pm-status-tag blocked-tag">Blocked</span>`;
          } else if (req && req.status === 'pending') {
            statusBadge = req.toUser === me
              ? `<span class="pm-status-tag incoming-req">New Request</span>`
              : `<span class="pm-status-tag pending">Pending</span>`;
          }

          const isPinnedPeer = pmPinnedPeersSet.has(peer.usernameLower);
          const item = document.createElement('div');
          item.className = 'pm-list-item' + (activeChatPeerLower === peer.usernameLower ? ' active' : '');
          item.onclick = () => selectPmChatPeer(peer.usernameLower, peerDir.username);
          item.innerHTML = `
            ${renderAvatarHTML(peerDir.username, peerDir.avatar || '', '', peerIsDev)}
            <div class="pm-item-info">
              <div class="pm-item-top">
                <span class="pm-item-name">
                  ${isPinnedPeer ? `<span class="pm-pinned-indicator" title="Pinned chat">📌</span>` : ''}
                  <span>@${esc(peerDir.username)}</span>
                  ${peerIsDev ? `<span class="dev-badge">⚡</span>` : ''}
                </span>
                <span style="display:inline-flex;align-items:center;gap:4px;">
                  <button type="button" class="pm-pin-btn ${isPinnedPeer ? 'is-pinned' : ''}" title="${isPinnedPeer ? 'Unpin chat' : 'Pin chat'}" aria-label="${isPinnedPeer ? 'Unpin chat' : 'Pin chat'}" onclick="togglePinPmChat('${esc(peer.usernameLower)}', event)">📌</button>
                  <span class="pm-item-time">${timeStr}</span>
                </span>
              </div>
              <div class="pm-item-preview">
                <span style="overflow:hidden;text-overflow:ellipsis;">${lastMsg?.fromUser === me ? '<span class="pm-ticks">✓✓</span> ' : ''}${esc(previewText)}</span>
                ${statusBadge}
              </div>
            </div>
          `;
          listEl.appendChild(item);
        });
      }
    } else if (activePmTab === 'requests') {
      if (incomingReqs.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.style.cssText = 'padding: 2rem 1rem; text-align: center; font-family: var(--mono); font-size: 0.68rem; color: var(--ink-muted);';
        emptyDiv.textContent = 'No pending incoming message requests.';
        listEl.appendChild(emptyDiv);
      } else {
        incomingReqs.forEach(req => {
          const peerLower = req.fromUser;
          const peerDir = usersDirectory[peerLower] || { username: req.fromDisplay || peerLower, avatar: '' };
          const notePreview = decryptedTextCache[req.docId] || '🔒 Encrypted request note';
          const item = document.createElement('div');
          item.className = 'pm-list-item' + (activeChatPeerLower === peerLower ? ' active' : '');
          item.onclick = () => selectPmChatPeer(peerLower, peerDir.username);
          item.innerHTML = `
            ${renderAvatarHTML(peerDir.username, peerDir.avatar || '', '', isDeveloperUser(peerLower))}
            <div class="pm-item-info">
              <div class="pm-item-top">
                <span class="pm-item-name">@${esc(peerDir.username)}</span>
                <span class="pm-status-tag incoming-req">Request</span>
              </div>
              <div class="pm-item-preview">${esc(notePreview)}</div>
            </div>
          `;
          listEl.appendChild(item);
        });
      }
    } else if (activePmTab === 'users' && isDev) {
      const filteredUsers = allUsersList.filter(u =>
        !searchVal || u.usernameLower.includes(searchVal) || u.username.toLowerCase().includes(searchVal)
      );

      if (filteredUsers.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.style.cssText = 'padding: 2rem 1rem; text-align: center; font-family: var(--mono); font-size: 0.68rem; color: var(--ink-muted);';
        emptyDiv.textContent = 'No users found.';
        listEl.appendChild(emptyDiv);
      } else {
        filteredUsers.forEach(u => {
          const peerIsDev = isDeveloperUser(u.usernameLower);
          const pk = getConversationPairKey(me, u.usernameLower);
          const req = msgRequestsByPair[pk];
          let tagHTML = `<span class="pm-status-tag direct-dev">⚡ Direct Access</span>`;
          if (req && req.status === 'blocked') {
            tagHTML = `<span class="pm-status-tag blocked-tag">Blocked</span>`;
          }

          const item = document.createElement('div');
          item.className = 'pm-list-item' + (activeChatPeerLower === u.usernameLower ? ' active' : '');
          item.onclick = () => selectPmChatPeer(u.usernameLower, u.username);
          item.innerHTML = `
            ${renderAvatarHTML(u.username, u.avatar || '', '', peerIsDev)}
            <div class="pm-item-info">
              <div class="pm-item-top">
                <span class="pm-item-name">
                  <span>@${esc(u.username)}</span>
                  ${peerIsDev ? `<span class="dev-badge">⚡ Developer</span>` : ''}
                </span>
                ${tagHTML}
              </div>
              <div class="pm-item-preview">${esc(u.bio || 'Paper Flow Member')}</div>
            </div>
          `;
          listEl.appendChild(item);
        });
      }
    }

    // 4. Right Main Chat Pane Rendering
    if (!activeChatPeerLower) {
      mainEl.innerHTML = `
        <div class="pm-empty-welcome">
          <div style="font-size: 3rem;">🔒</div>
          <h3>Paper Messages</h3>
          <p>
            End-to-end encrypted WhatsApp-style messaging inside Paper Flow.<br>
            Your username <strong>@${esc(currentUser.username)}</strong> remains constant throughout.
          </p>
          <p style="margin-top: 0.65rem; font-family: var(--mono); font-size: 0.68rem;">
            ${isDev
              ? `⚡ <strong>Developer Access (@Marvelist):</strong> You have direct access to message any user from the All Users panel without sending a request.`
              : `📩 Click any user's profile on the Flow Board or search their <strong>exact @username</strong> on the left to send a short request message.`
            }
          </p>
          <button type="button" class="btn-small" style="margin-top: 1rem;" onclick="switchViewMode('board')">← Back to Flow Board</button>
        </div>
      `;
      return;
    }

    const peerLower = activeChatPeerLower;
    const peerDir = usersDirectory[peerLower] || { username: peerLower, usernameLower: peerLower, avatar: '', bio: '' };
    const peerName = peerDir.username || peerLower;
    const peerIsDev = isDeveloperUser(peerLower);
    const pairKey = getConversationPairKey(me, peerLower);
    const reqRecord = msgRequestsByPair[pairKey];
    const isBlocked = Boolean(reqRecord && reqRecord.status === 'blocked');
    const blockedByMe = Boolean(isBlocked && (!reqRecord.blockedBy || reqRecord.blockedBy === me));
    const messages = paperMessagesByPair[pairKey] || [];
    const unlocked = canDirectMessageWithoutRequest(peerLower);

    // Preserve any text typed into inputs before re-render
    const prevMsgDraft = document.getElementById('pmMessageInput')?.value || '';
    const prevReqDraft = document.getElementById('pmRequestNoteInput')?.value || '';
    const prevArea = document.getElementById('pmMessagesScrollArea');
    const wasNearBottom = prevArea ? (prevArea.scrollHeight - prevArea.scrollTop - prevArea.clientHeight < 120) : true;
    const prevScrollTop = prevArea ? prevArea.scrollTop : null;

    const peerLastReadAt = Number(pmReceiptsByPair[pairKey]?.[peerLower] || 0);
    const peerTypingTs = Number(pmTypingByPair[pairKey]?.[peerLower] || 0);
    const isPeerTyping = Boolean(peerTypingTs && Date.now() - peerTypingTs < 6500);
    if (!isBlocked) {
      markPmThreadSeen(pairKey, peerLower, messages);
    }

    const threadQ = activePmThreadSearch.trim().toLowerCase();
    const visibleMessages = threadQ
      ? messages.filter(m => {
          const meta = decryptedMetaCache[m.docId] || { text: decryptedTextCache[m.docId] || '' };
          return String(meta.text || '').toLowerCase().includes(threadQ);
        })
      : messages;

    const bubblesHTML = visibleMessages.map(m => {
      const isOutgoing = m.fromUser === me;
      const meta = decryptedMetaCache[m.docId] || {
        text: decryptedTextCache[m.docId] !== undefined ? decryptedTextCache[m.docId] : '🔒 Decrypting…',
        reply: null,
        img: ''
      };
      const text = meta.text !== undefined ? meta.text : '';
      const timeLabel = m.createdAt
        ? new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
      const isSeen = Boolean(isOutgoing && peerLastReadAt >= (Number(m.createdAt) || 0));
      const seenLabel = (isSeen && peerLastReadAt)
        ? new Date(peerLastReadAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
      const rawReacts = pmReactionsByMsg[m.docId] || {};
      const counts = {};
      Object.entries(rawReacts).forEach(([u, em]) => {
        if (!em) return;
        if (!counts[em]) counts[em] = { emoji: em, count: 0, mine: false };
        counts[em].count++;
        if (u === me) counts[em].mine = true;
      });
      const reactionsArr = Object.values(counts);
      const canEdit = Boolean(isOutgoing && !m.isRequestNote && meta.text);
      const canUnsend = Boolean(isOutgoing);

      let bubbleRow = '';
      if (_pfWasm) {
        bubbleRow = pfWasmCall('msg_bubble_html', JSON.stringify({
          msgDocId: m.docId,
          isOutgoing,
          isSeen,
          isRequestNote: Boolean(m.isRequestNote),
          edited: Boolean(m.editedAt && m.editedAt > 0),
          canEdit,
          canUnsend,
          text,
          timeLabel,
          seenLabel,
          replyFrom: meta.reply?.from || '',
          replyPreview: meta.reply?.preview || '',
          replyDocId: meta.reply?.docId || '',
          imageUrl: meta.img || '',
          highlight: threadQ,
          reactions: reactionsArr
        })) || '';
      }
      if (!bubbleRow) {
        bubbleRow = `
          <div class="pm-bubble-row ${isOutgoing ? 'outgoing' : 'incoming'}" id="pm-row-${esc(m.docId)}" data-docid="${esc(m.docId)}">
            <div class="pm-bubble-wrap"><div class="pm-bubble">
              ${m.isRequestNote ? `<div class="pm-bubble-req-tag">📩 Short Request Message</div>` : ''}
              ${meta.img ? `<img class="pm-bubble-photo" src="${esc(meta.img)}" alt="Encrypted photo" loading="lazy" onclick="openLightbox('${esc(meta.img)}')" />` : ''}
              <div>${esc(text)}</div>
              <div class="pm-bubble-meta">
                ${m.editedAt ? `<span class="pm-edited-tag">edited</span>` : ''}
                <span>${timeLabel}</span>
                ${isOutgoing ? (isSeen ? `<span class="pm-ticks pm-ticks-seen">✓✓ Seen</span>` : `<span class="pm-ticks pm-ticks-sent">✓ Sent</span>`) : ''}
              </div>
            </div></div>
          </div>
        `;
      }

      const pickerHTML = openPmReactionPickerDocId === m.docId
        ? `<div style="display:flex;justify-content:${isOutgoing ? 'flex-end' : 'flex-start'};">
             <div class="pm-reaction-picker" onclick="event.stopPropagation()">
               ${PM_QUICK_REACTIONS.map(em => `<button type="button" class="pm-reaction-pick-btn" onclick="togglePmReaction('${esc(m.docId)}', '${em}', event)">${em}</button>`).join('')}
             </div>
           </div>`
        : '';

      const unsendConfirmHTML = pendingPmUnsendDocId === m.docId
        ? `<div style="display:flex;justify-content:${isOutgoing ? 'flex-end' : 'flex-start'};">
             <div class="pm-unsend-confirm" onclick="event.stopPropagation()">
               <span>Unsend this message?</span>
               <button type="button" class="btn-small" style="color:#dc2626;border-color:#dc2626;padding:1px 8px;font-size:0.64rem;" onclick="confirmPmUnsend('${esc(m.docId)}', event)">Unsend</button>
               <button type="button" class="btn-small" style="padding:1px 8px;font-size:0.64rem;" onclick="cancelPmUnsend(event)">Cancel</button>
             </div>
           </div>`
        : '';

      return bubbleRow + pickerHTML + unsendConfirmHTML;
    }).join('');
    const typingHTML = isPeerTyping
      ? (pfWasmCall('typing_bar_html', peerName) || `<div class="pm-typing-indicator">@${esc(peerName)} is typing…</div>`)
      : '';

    let incomingApprovalBoxHTML = '';
    if (!isBlocked && !unlocked && reqRecord && reqRecord.status === 'pending' && reqRecord.toUser === me) {
      const reqNote = decryptedTextCache[reqRecord.docId] || '🔒 Encrypted request message';
      incomingApprovalBoxHTML = `
        <div class="pm-request-approval-box">
          <h4>📩 Message Request from @${esc(peerName)}</h4>
          <p>"${esc(reqNote)}"</p>
          <p style="font-size:0.7rem;">Accept this request to allow @${esc(peerName)} to chat with you on Paper Messages.</p>
          <div class="pm-request-actions">
            <button type="button" class="btn-pm-accept" onclick="respondToPaperMessageRequest('${pairKey}', 'accept')">✓ Accept Request</button>
            <button type="button" class="btn-pm-decline" onclick="respondToPaperMessageRequest('${pairKey}', 'decline')">✕ Decline</button>
          </div>
        </div>
      `;
    }

    let contextStripHTML = '';
    if (activePmEditTarget && activePmEditTarget.peerLower === peerLower) {
      contextStripHTML = `
        <div class="pm-context-strip">
          <div class="pm-context-meta"><span style="font-weight:700;color:var(--accent);">✎ Editing message</span></div>
          <button type="button" class="pm-context-close" onclick="cancelPmEdit()" aria-label="Cancel edit">✕</button>
        </div>
      `;
    } else if (activePmReplyTarget) {
      contextStripHTML = `
        <div class="pm-context-strip">
          <div class="pm-context-meta">
            <span style="font-weight:700;color:var(--accent);">↩ @${esc(activePmReplyTarget.from)}</span>
            <span class="pm-context-text">${esc(activePmReplyTarget.preview)}</span>
          </div>
          <button type="button" class="pm-context-close" onclick="cancelPmReply()" aria-label="Cancel reply">✕</button>
        </div>
      `;
    } else if (pendingPmPhotoData) {
      contextStripHTML = `
        <div class="pm-context-strip">
          <div class="pm-context-meta">
            <img class="pm-context-thumb" src="${esc(pendingPmPhotoData)}" alt="Pending photo" />
            <span class="pm-context-text">🔒 Encrypted photo ready to send</span>
          </div>
          <button type="button" class="pm-context-close" onclick="clearPendingPmPhoto()" aria-label="Remove photo">✕</button>
        </div>
      `;
    }

    let bottomBarHTML = '';
    if (isBlocked) {
      bottomBarHTML = `
        <div class="pm-request-composer" style="border-top-color: #dc2626;">
          <div class="pm-request-composer-label" style="color: #dc2626; display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; flex-wrap: wrap;">
            <span>${blockedByMe ? `🚫 You blocked <strong>@${esc(peerName)}</strong>. Messaging is disabled.` : `🚫 This conversation is blocked.`}</span>
            ${blockedByMe ? `<button type="button" class="btn-small" onclick="toggleBlockPaperChat('${esc(peerLower)}')">Unblock @${esc(peerName)}</button>` : ''}
          </div>
        </div>
      `;
    } else if (unlocked) {
      bottomBarHTML = `
        ${contextStripHTML}
        <div class="pm-compose-bar">
          <input type="file" id="pmPhotoInput" accept="image/*" style="display:none" onchange="handlePmPhotoSelect(event)" />
          <button type="button" class="pm-attach-btn" onclick="document.getElementById('pmPhotoInput')?.click()" title="Attach encrypted photo" aria-label="Attach encrypted photo">📎</button>
          <input
            type="text"
            class="pm-compose-input"
            id="pmMessageInput"
            placeholder="${activePmEditTarget ? 'Edit your encrypted message…' : `Message @${esc(peerName)} as @${esc(currentUser.username)} (AES-256 encrypted)…`}"
            maxlength="2000"
            value="${esc(prevMsgDraft)}"
            oninput="handlePmComposerTyping('${esc(peerLower)}', this.value)"
            onkeydown="if(event.key==='Enter'){event.preventDefault();sendEncryptedChatMessage('${esc(peerLower)}');}"
          />
          <button type="button" class="btn-pm-send" onclick="sendEncryptedChatMessage('${esc(peerLower)}')" title="${activePmEditTarget ? 'Save Edit' : 'Send Encrypted Message'}">${activePmEditTarget ? '✓' : '➤'}</button>
        </div>
      `;
    } else if (reqRecord && reqRecord.status === 'pending' && reqRecord.fromUser === me) {
      bottomBarHTML = `
        <div class="pm-request-composer">
          <div class="pm-request-composer-label">
            ⏳ Short request message sent to <strong>@${esc(peerName)}</strong>. Waiting for @${esc(peerName)} to accept before you can send more messages.
          </div>
        </div>
      `;
    } else if (reqRecord && reqRecord.status === 'pending' && reqRecord.toUser === me) {
      bottomBarHTML = `
        <div class="pm-request-composer">
          <div class="pm-request-composer-label">
            📩 Accept <strong>@${esc(peerName)}</strong>’s request above to start messaging.
          </div>
        </div>
      `;
    } else {
      bottomBarHTML = `
        <div class="pm-request-composer">
          <div class="pm-request-composer-label">
            🔒 Before messaging <strong>@${esc(peerName)}</strong>, send a short encrypted request message first (max 180 chars):
          </div>
          <div style="display:flex;gap:0.5rem;align-items:center;">
            <input
              type="text"
              class="pm-compose-input"
              id="pmRequestNoteInput"
              placeholder="Write a short request message to @${esc(peerName)}…"
              maxlength="180"
              value="${esc(prevReqDraft)}"
              onkeydown="if(event.key==='Enter'){event.preventDefault();sendPaperMessageRequest('${esc(peerLower)}');}"
            />
            <button type="button" class="btn-pm-accept" onclick="sendPaperMessageRequest('${esc(peerLower)}')">Send Request ➤</button>
          </div>
        </div>
      `;
    }

    mainEl.innerHTML = `
      <div class="pm-chat-header">
        <div class="pm-chat-header-left">
          <button type="button" class="pm-mobile-back" onclick="closeMobilePmChat()" aria-label="Back to chats" title="Back to chats">←</button>
          <span class="clickable-profile" onclick="openUserProfileModal('${esc(peerName)}', '${esc(peerLower)}', event)" style="display:inline-flex;align-items:center;gap:0.55rem;">
            ${renderAvatarHTML(peerName, peerDir.avatar || '', '', peerIsDev)}
            <div>
              <div class="pm-peer-title">
                <span>@${esc(peerName)}</span>
                ${peerIsDev ? `<span class="dev-badge">⚡ Developer</span>` : ''}
              </div>
              <div class="pm-peer-sub">🔒 End-to-End Encrypted · Click to view profile</div>
            </div>
          </span>
        </div>
        <div class="pm-chat-header-right">
          <button type="button" class="btn-pm-header-icon ${isPmThreadSearchOpen ? 'active' : ''}" onclick="togglePmThreadSearch(event)" title="Search messages" aria-label="Search messages">🔍</button>
          <button type="button" class="btn-pm-header-icon ${pmPinnedPeersSet.has(peerLower) ? 'active' : ''}" onclick="togglePinPmChat('${esc(peerLower)}', event)" title="${pmPinnedPeersSet.has(peerLower) ? 'Unpin chat' : 'Pin chat'}" aria-label="Pin chat">📌</button>
          <span class="pm-status-tag ${isBlocked ? 'blocked-tag' : (unlocked ? 'incoming-req' : 'pending')}">
            ${isBlocked ? '🚫 Blocked' : (isDev ? '⚡ Dev Direct' : (unlocked ? '✓ Connected' : '🔒 Request Gate'))}
          </span>
          <button type="button" class="btn-pm-more" onclick="togglePmChatMenu(event)" title="Chat options" aria-label="Chat options">⋮</button>
          <div class="pm-chat-dropdown ${isPmChatMenuOpen ? 'open' : ''}" id="pmChatHeaderDropdown" onclick="event.stopPropagation()">
            <button type="button" class="pm-dropdown-item" onclick="isPmChatMenuOpen=false; openUserProfileModal('${esc(peerName)}', '${esc(peerLower)}', event)">
              <span>👤</span>
              <span>View @${esc(peerName)} Profile</span>
            </button>
            <button type="button" class="pm-dropdown-item" onclick="isPmChatMenuOpen=false; togglePinPmChat('${esc(peerLower)}', event)">
              <span>📌</span>
              <span>${pmPinnedPeersSet.has(peerLower) ? 'Unpin Chat' : 'Pin Chat'}</span>
            </button>
            <button type="button" class="pm-dropdown-item danger" onclick="toggleBlockPaperChat('${esc(peerLower)}')">
              <span>${isBlocked ? '🔓' : '🚫'}</span>
              <span>${isBlocked ? `Unblock @${esc(peerName)}` : `Block @${esc(peerName)}`}</span>
            </button>
          </div>
        </div>
      </div>

      ${isPmThreadSearchOpen ? `
        <div class="pm-thread-search-bar">
          <input type="text" id="pmThreadSearchInput" value="${esc(activePmThreadSearch)}" placeholder="Search messages in this chat…" oninput="handlePmThreadSearch(this.value)" />
          <span class="pm-thread-search-count">${visibleMessages.length}/${messages.length}</span>
          <button type="button" class="pm-context-close" onclick="togglePmThreadSearch(event)" aria-label="Close search">✕</button>
        </div>
      ` : ''}

      <div class="pm-messages-area" id="pmMessagesScrollArea">
        <div class="pm-e2ee-banner">
          🔒 Messages, replies, and photos in <strong>Paper Messages</strong> are end-to-end encrypted with AES-256-GCM.<br>
          Your username <strong>@${esc(currentUser.username)}</strong> is constant.
        </div>
        ${threadQ && visibleMessages.length === 0 ? `<div style="text-align:center;padding:1.5rem;font-family:var(--mono);font-size:0.72rem;color:var(--ink-muted);">No messages match “${esc(activePmThreadSearch)}”.</div>` : bubblesHTML}
        ${typingHTML}
        ${incomingApprovalBoxHTML}
      </div>

      ${bottomBarHTML}
    `;

    const scrollArea = document.getElementById('pmMessagesScrollArea');
    if (scrollArea) {
      if (window.__pmForceScrollBottom || wasNearBottom || prevScrollTop === null) {
        scrollArea.scrollTop = scrollArea.scrollHeight;
      } else {
        scrollArea.scrollTop = prevScrollTop;
      }
      window.__pmForceScrollBottom = false;
    }
  };

  // ── FLOW REPORTING (THREE DOTS ON EACH FLOW, AUTO-REMOVE >3 REPORTS, DEV VIEW) ──
  window.toggleCardMoreMenu = function (postId, e) {
    if (e) e.stopPropagation();
    const nextId = openCardMoreMenuId === postId ? null : postId;
    openCardMoreMenuId = nextId;
    document.querySelectorAll('.card-more-dropdown').forEach(el => {
      el.classList.toggle('open', el.id === `card-more-menu-${nextId}`);
    });
  };

  document.addEventListener('click', () => {
    if (openCardMoreMenuId) {
      openCardMoreMenuId = null;
      document.querySelectorAll('.card-more-dropdown.open').forEach(el => el.classList.remove('open'));
    }
    if (isPmChatMenuOpen) {
      isPmChatMenuOpen = false;
      document.getElementById('pmChatHeaderDropdown')?.classList.remove('open');
    }
  });

  window.submitFlowReport = async function (postId, reason = 'Reported by community member') {
    openCardMoreMenuId = null;
    document.querySelectorAll('.card-more-dropdown.open').forEach(el => el.classList.remove('open'));

    const post = allPosts.find(p => p.id === postId);
    if (!post) return;

    const actorKey = getCurrentActorKey();
    const safeActorId = actorKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const reportDocId = `__report__${postId}__${safeActorId}`;
    const existingList = reportsByPost[postId] || [];
    const alreadyReported = existingList.some(r => r.actorKey === actorKey || r.docId === reportDocId);

    if (alreadyReported) {
      showToast('You have already reported this flow.');
      return;
    }

    try {
      await setDoc(doc(db, "posts", reportDocId), {
        title: null,
        body: reason.slice(0, 300),
        tag: 'other',
        alias: (currentUser?.username || 'Reader').slice(0, 30),
        ts: serverTimestamp(),
        docType: 'report',
        postId,
        actorKey,
        reporterUsername: currentUser?.username || 'Reader',
        reason: reason.slice(0, 200),
        flowTitleSnapshot: (post.title || '').slice(0, 120),
        flowBodySnapshot: (post.hasEmptyBody ? '[Media Attachment Flow]' : (post.body || '')).slice(0, 600),
        flowAuthorSnapshot: post.authorUsername ? `@${post.alias || post.authorUsername}` : (post.alias || 'Anonymous'),
        createdAt: Date.now()
      });

      const newCount = existingList.length + 1;
      if (newCount > 3) {
        await deleteDoc(doc(db, "posts", postId));
        showToast('Flow reached more than 3 reports and has been automatically removed.');
      } else {
        showToast(`Flow reported to @Marvelist (${newCount}/3 before auto-removal).`);
      }
    } catch (e) {
      console.error(e);
      showToast('Could not submit report.');
    }
  };

  window.dismissReportsForPost = async function (postId) {
    if (!currentUser || !isDeveloperUser(currentUser.usernameLower)) return;
    const list = reportsByPost[postId] || [];
    try {
      await Promise.allSettled(list.map(r => deleteDoc(doc(db, "posts", r.docId))));
      showToast('Reports cleared for this flow.');
    } catch (e) {
      showToast('Could not clear reports.');
    }
  };

  window.deleteReportedFlowAsDev = async function (postId) {
    if (!currentUser || !isDeveloperUser(currentUser.usernameLower)) return;
    const list = reportsByPost[postId] || [];
    deletedPostIdsSet.add(postId);
    saveDeletedPostIdsSet();
    removePostFromLocalCaches(postId);
    renderAll();

    if (isFirestoreQuotaExhausted || getQuotaCooldownRemainingMs() > 0) {
      showToast('Reported flow removed from board.');
      return;
    }
    try {
      await deleteDoc(doc(db, "posts", postId));
      await Promise.allSettled(list.map(r => deleteDoc(doc(db, "posts", r.docId))));
      showToast('Reported flow & reports deleted.');
    } catch (e) {
      if (isQuotaError(e)) {
        markFirestoreQuotaExhausted();
        showToast('Reported flow removed from board.');
      } else {
        showToast('Could not delete reported flow.');
      }
    }
  };

  function getReportedPostGroups() {
    return Object.entries(reportsByPost)
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([postId, reports]) => {
        const livePost = allPosts.find(p => p.id === postId) || null;
        const latestAt = Math.max(...reports.map(r => r.createdAt || 0));
        return { postId, reports, livePost, latestAt };
      })
      .sort((a, b) => b.reports.length - a.reports.length || b.latestAt - a.latestAt);
  }

  // ── AI-SUMMARIZED TECH & AI NEWS ENGINE (EXCLUSIVE TO NEWS COLUMN, SORTED BY DATE) ──
  function getPostTimestampMs(post) {
    if (!post) return 0;
    if (typeof post.publishedAt === 'number' && post.publishedAt > 0) return post.publishedAt;
    if (typeof post.createdAt === 'number' && post.createdAt > 0) return post.createdAt;
    if (post.ts && typeof post.ts.toDate === 'function') return post.ts.toDate().getTime();
    if (typeof post.ts === 'number' && post.ts > 0) return post.ts;
    if (typeof post.publishedAt === 'string') {
      const parsed = Date.parse(post.publishedAt);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return 0;
  }

  function formatNewsFullDate(ms) {
    if (!ms || Number.isNaN(Number(ms))) return '';
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '';
    const datePart = d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
    const timePart = d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit'
    });
    return `${datePart} · ${timePart}`;
  }

  function formatNewsDateGroupLabel(ms) {
    if (!ms || Number.isNaN(Number(ms))) return 'Latest News';
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return 'Latest News';
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    const yest = new Date(now.getTime() - 86400000);
    const yestKey = `${yest.getFullYear()}-${yest.getMonth()}-${yest.getDate()}`;
    const itemKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

    const fullStr = d.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
    if (itemKey === todayKey) return `Today — ${fullStr}`;
    if (itemKey === yestKey) return `Yesterday — ${fullStr}`;
    return fullStr;
  }

  NEWS_TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;

  function isNewsWithin10DaysOrStarred(item) {
    if (!item) return false;
    const id = item.id || '';
    if (id && (isPostStarredByCurrentUser(id) || Boolean(starredPostsArchiveMap && starredPostsArchiveMap[id]))) {
      return true;
    }
    const pubMs = getPostTimestampMs(item) || Number(item.publishedAt || item.createdAt || item.ts) || 0;
    if (!pubMs) return true;
    return pubMs >= (Date.now() - NEWS_TEN_DAYS_MS);
  }

  window.setNewsSortMode = function(mode) {
    if (mode === 'personalized' || mode === 'date') {
      const prevMode = newsSortMode;
      newsSortMode = mode;
      localStorage.setItem('pf_news_sort_mode', mode);
      shouldAnimateFeedCards = false;
      window.resetLockedNewsScores();
      if (mode === 'personalized') {
        analyzeUserNewsTasteWithAi(false).catch(() => {});
      }
      renderFeed();
      if (prevMode !== mode) {
        triggerScreenSwipeAnimation(mode === 'date' ? 'right' : 'left', false);
      }
    }
  };

  function cleanRoboticNewsBodyClient(text) {
    const w = pfWasmCall('clean_news', String(text || ''));
    if (w !== null) return w;
    return String(text || '')
      .replace(/📌\s*(Executive Briefing|Key Overview)\s*:\s*/gi, '')
      .replace(/🔍\s*(Technical\s*&\s*Industry\s*(Breakdown|Details))\s*:\s*/gi, '')
      .replace(/💡\s*(Why It Matters(\s*&\s*Key Takeaways)?)\s*:\s*/gi, '')
      .replace(/⚡\s*(The Unfiltered Verdict|Why It Matters Now)\s*:\s*/gi, '')
      .replace(/(^|\n\s*\n)\s*(?:🔥|⚡|📌|🔍|💡)\s+/g, '$1')
      .trim();
  }

  function loadCachedAiTechNews() {
    try {
      const raw = localStorage.getItem(AI_NEWS_CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.items)) {
        aiTechNewsItems = parsed.items
          .filter(it => isNewsWithin10DaysOrStarred(it))
          .map(it => ({
            ...it,
            body: cleanRoboticNewsBodyClient(it.body || '')
          }));
        aiNewsLastUpdated = parsed.updatedAt || 0;
        aiNewsLastSyncWasFresh = false;
      }
    } catch (e) {}
  }
  loadCachedAiTechNews();

  function getCombinedNewsColumnPosts() {
    const aiLen = aiTechNewsItems ? aiTechNewsItems.length : 0;
    const postsLen = allPosts ? allPosts.length : 0;
    const firstPostId = postsLen > 0 ? allPosts[0].id : '';
    const uKey = getCanonicalNewsProfileKey();
    const uDbTs = (typeof userNewsDb !== 'undefined' && userNewsDb) ? (userNewsDb.updatedAt || 0) : 0;
    const starredKeysCount = starredPostsArchiveMap ? Object.keys(starredPostsArchiveMap).length : 0;
    const cacheSig = `${aiLen}:${aiNewsLastUpdated}:${postsLen}:${firstPostId}:${newsSortMode}:${newsDateSortOrder}:${uKey}:${uDbTs}:${starredKeysCount}`;

    if (combinedNewsCacheList && combinedNewsCacheSig === cacheSig) {
      return combinedNewsCacheList;
    }

    const mapById = new Map();
    const seenUrls = new Set();
    const liveCountsByCategory = {};

    // 1. Live Server-Balanced & Personalized News items (Zero Firebase dependency)
    (aiTechNewsItems || []).forEach(item => {
      if (!item || !item.id) return;
      if (!isNewsWithin10DaysOrStarred(item)) return;
      const pubMs = getPostTimestampMs(item) || Date.now();
      const normUrl = String(item.linkUrl || '').trim().toLowerCase();
      if (normUrl) seenUrls.add(normUrl);
      const cleanedBody = cleanRoboticNewsBodyClient(item.body || '');
      const categoryKey = getRigidNewsCategoryKey(item);
      liveCountsByCategory[categoryKey] = (liveCountsByCategory[categoryKey] || 0) + 1;
      const scored = scoreNewsItemForCurrentUser({ ...item, body: cleanedBody, categoryKey });
      mapById.set(item.id, {
        ...item,
        body: cleanedBody,
        categoryKey,
        tag: 'news',
        isAiNews: true,
        summarizedByAi: true,
        docType: 'ai_news',
        publishedAt: pubMs,
        createdAt: pubMs,
        ts: pubMs,
        personalizedScore: scored.score,
        matchReason: scored.matchReason || item.matchReason || '',
        topics: scored.topics
      });
    });

    // 2. Starred News items saved in user's phone memory (even if older than 10 days)
    Object.values(starredPostsArchiveMap || {}).forEach(item => {
      if (!item || !item.id) return;
      const isNewsEntry = Boolean(item.isAiNews || item.docType === 'ai_news' || getEffectivePostCategory(item) === 'news');
      if (!isNewsEntry || !isPostStarredByCurrentUser(item.id)) return;
      if (mapById.has(item.id)) return;
      const pubMs = getPostTimestampMs(item) || Date.now();
      const cleanedBody = cleanRoboticNewsBodyClient(item.body || '');
      const categoryKey = getRigidNewsCategoryKey(item);
      const scored = scoreNewsItemForCurrentUser({ ...item, body: cleanedBody, categoryKey });
      mapById.set(item.id, {
        ...item,
        body: cleanedBody,
        categoryKey,
        tag: 'news',
        savedOnPhone: true,
        publishedAt: pubMs,
        createdAt: pubMs,
        ts: pubMs,
        personalizedScore: scored.score,
        matchReason: scored.matchReason || item.matchReason || '',
        topics: scored.topics
      });
    });

    // 3. Community-posted flows in the 'news' category (within 10 days or starred)
    (allPosts || []).forEach(post => {
      if (getEffectivePostCategory(post) === 'news') {
        if (!isNewsWithin10DaysOrStarred(post)) return;
        if (!mapById.has(post.id)) {
          const categoryKey = getRigidNewsCategoryKey(post);
          const scored = scoreNewsItemForCurrentUser({ ...post, categoryKey });
          mapById.set(post.id, {
            ...post,
            categoryKey,
            personalizedScore: scored.score,
            matchReason: scored.matchReason || '',
            topics: scored.topics
          });
        }
      }
    });

    // 4. Offline-only backfill: ONLY inject static seeds for a category if live news has < 3 stories for that category
    getClientGuaranteedMultiSectorPosts().forEach(seedPost => {
      const categoryKey = getRigidNewsCategoryKey(seedPost);
      if ((liveCountsByCategory[categoryKey] || 0) >= 3) return;
      const normUrl = String(seedPost.linkUrl || '').trim().toLowerCase();
      if (!mapById.has(seedPost.id) && (!normUrl || !seenUrls.has(normUrl))) {
        if (normUrl) seenUrls.add(normUrl);
        liveCountsByCategory[categoryKey] = (liveCountsByCategory[categoryKey] || 0) + 1;
        const scored = scoreNewsItemForCurrentUser({ ...seedPost, categoryKey });
        mapById.set(seedPost.id, {
          ...seedPost,
          categoryKey,
          personalizedScore: scored.score,
          matchReason: scored.matchReason || '',
          topics: scored.topics
        });
      }
    });

    combinedNewsCacheSig = cacheSig;
    combinedNewsCacheList = Array.from(mapById.values()).sort((a, b) => {
      if (newsSortMode === 'personalized') {
        const sDiff = (b.personalizedScore || 0) - (a.personalizedScore || 0);
        if (Math.abs(sDiff) >= 6) return sDiff;
      }
      const aTime = getPostTimestampMs(a);
      const bTime = getPostTimestampMs(b);
      return newsDateSortOrder === 'oldest' ? (aTime - bTime) : (bTime - aTime);
    });
    return combinedNewsCacheList;
  }

  NEWS_SECTOR_DEFINITIONS = [
    {
      key: 'cinema',
      label: '🎬 Cinema (All)',
      shortLabel: 'Cinema',
      dotClass: 'dot-sector-cinema',
      urls: [
        'https://images.unsplash.com/photo-1518676590629-3dcbd9c5a5c9?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1460881680858-30d872d5b530?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1505686994434-e3cc5abf1330?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1598899134739-24c46f58b8c0?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'hollywood',
      label: '↳ Hollywood',
      shortLabel: 'Hollywood',
      dotClass: 'dot-sector-hollywood',
      isSubcategory: true,
      parentKey: 'cinema',
      urls: [
        'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1509316975850-ff9c5deb0cd9?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1440404653325-ab127d49abc1?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1594909122845-11baa439b7bf?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1574267432553-4b4628081c31?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1485846234645-a62644f84728?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1524985069026-dd778a71c7b4?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'bollywood',
      label: '↳ Bollywood',
      shortLabel: 'Bollywood',
      dotClass: 'dot-sector-bollywood',
      isSubcategory: true,
      parentKey: 'cinema',
      urls: [
        'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1570168007204-dfb528c6958f?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1567157577867-05ccb1388e66?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'marvel',
      label: '🦸 Marvel',
      shortLabel: 'Marvel',
      dotClass: 'dot-sector-marvel',
      urls: [
        'https://images.unsplash.com/photo-1635805737707-575885ab0820?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1608889175123-8ee362201f81?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1612036782180-6f0b6cd846fe?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1569003339405-ea396a5a8a90?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1531259683007-016a7b628fc3?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1588497859490-85d1c17db96d?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1559535332-db9971090158?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'facts',
      label: '🤯 Facts',
      shortLabel: 'Facts',
      dotClass: 'dot-sector-facts',
      urls: [
        'https://images.unsplash.com/photo-1560275619-4662e36fa65c?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1457369804613-52c61a468e7d?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1461360370896-922624d12aa1?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1509228468518-180dd4864904?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'science',
      label: '🔬 Science',
      shortLabel: 'Science',
      dotClass: 'dot-sector-science',
      urls: [
        'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1532094349884-543bc11b234d?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1507413245164-6160d8298b31?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1518152006812-edab29b069ac?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1614730321146-b6fa6a46bcb4?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1579154204601-01588f351e67?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1581093458791-9f3c3900df4b?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'games',
      label: '🎮 Games',
      shortLabel: 'Games',
      dotClass: 'dot-sector-games',
      urls: [
        'https://images.unsplash.com/photo-1511512578047-dfb367046420?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1550745165-9bc0b252726f?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1538481199705-c710c4e965fc?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1612287230202-1ff1d85d1bdf?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1552820728-8b83bb6b773f?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1593305841991-05c297ba4575?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1605901309584-818e25960a8f?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'hotties',
      label: '🔞 Hotties (18+)',
      shortLabel: 'Hotties (18+)',
      dotClass: 'dot-sector-hotties',
      urls: [
        'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1515886657613-9f3515b0c78f?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1469334031218-e382a71b716b?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1509631179647-0177331693ae?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'ai',
      label: '🤖 AI & Frontier Models',
      shortLabel: 'AI & Models',
      dotClass: 'dot-sector-ai',
      urls: [
        'https://images.unsplash.com/photo-1677442136019-21780ecad995?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1655720828018-edd2daec9349?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1485827404703-89b55fcc595e?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1531746790731-6c087fecd65a?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1634017839464-5c339ebe3cb4?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1639762681485-074b7f938ba0?auto=format&fit=crop&w=1200&q=80'
      ]
    },
    {
      key: 'tech',
      label: '💻 Tech, Chips & Cyber',
      shortLabel: 'Tech & Silicon',
      dotClass: 'dot-sector-tech',
      urls: [
        'https://images.unsplash.com/photo-1518770660439-4636190af475?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1591799264318-7e6ef8ddb7ea?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1555664424-778a1e5e1b48?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1563770660941-20978e870e26?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1558494949-ef010cbdcc31?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1563986768609-322da13575f3?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1544197150-b99a580bb7a8?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1517694712202-14dd9538aa97?auto=format&fit=crop&w=1200&q=80',
        'https://images.unsplash.com/photo-1461749280684-dccba630e2f6?auto=format&fit=crop&w=1200&q=80'
      ]
    }
  ];

  CLIENT_NEWS_TOPIC_BANNERS = NEWS_SECTOR_DEFINITIONS;

  function getClientGuaranteedMultiSectorPosts() {
    const now = Date.now();
    const hr = 3600 * 1000;
    const rawSeeds = [
      {
        id: '__ainews__sector_hollywood_1',
        categoryKey: 'hollywood',
        title: 'Christopher Nolan’s Next IMAX Epic Locks Principal Cast as Practical Set Construction Begins',
        body: [
          'Universal Pictures and Christopher Nolan have officially locked the ensemble cast and custom 65mm IMAX camera rigs for his upcoming theatrical event film, with massive practical sets already rising across three continents. Following the historic billion-dollar triumph of Oppenheimer, studio executives granted Nolan unprecedented creative autonomy and a dedicated theatrical window.',
          'Cinematographer Hoyte van Hoytema confirmed that the production is debuting newly engineered lighter-weight IMAX film housings capable of capturing intimate handheld dialogue scenes without sacrificing 18K-equivalent analog resolution. Sound designers are simultaneously testing a revised theatrical mix protocol so dialogue remains crystal-clear even during thunderous practical action sequences.',
          'For Hollywood exhibitors, the production represents the gold standard of event cinema—proving that audiences will pack premium large-format auditoriums months in advance when filmmakers commit to tangible, large-scale spectacle over generic green-screen backlots.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1200&q=80',
        topic: 'Hollywood Cinema',
        topicTags: ['Hollywood Cinema', 'Cinema & Film'],
        sourceName: 'Variety Hollywood',
        linkUrl: 'https://variety.com/2026/film/news/christopher-nolan-imax-epic-production-update/',
        publishedAt: now - 2 * hr
      },
      {
        id: '__ainews__sector_hollywood_2',
        categoryKey: 'hollywood',
        title: 'Denis Villeneuve Shares Update on Dune Messiah Screenplay and IMAX Desert Filming Schedule',
        body: [
          'Director Denis Villeneuve revealed that pre-visualization and costume design for the conclusion of Paul Atreides’ theatrical arc are ahead of schedule, bringing back Timothée Chalamet, Zendaya, Florence Pugh, and Anya Taylor-Joy. Rather than treating the third installment as a simple sequel, Villeneuve described the script as a dramatic philosophical reckoning that subverts traditional blockbuster tropes.',
          'Production designer Patrice Vermette and composer Hans Zimmer have already begun crafting new sonic motifs and monumental architectural miniatures for Arrakis’ imperial capital. Location scouts have secured previously unfilmed desert canyons in Jordan and Abu Dhabi to give the finale a distinct visual palette.',
          'Box office analysts project the conclusion to be one of Hollywood’s biggest global releases of the decade, cementing hard sci-fi cinema as a premier theatrical draw.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1509316975850-ff9c5deb0cd9?auto=format&fit=crop&w=1200&q=80',
        topic: 'Hollywood Cinema',
        topicTags: ['Hollywood Cinema', 'Cinema & Film'],
        sourceName: 'The Hollywood Reporter',
        linkUrl: 'https://www.hollywoodreporter.com/movies/movie-news/dune-messiah-filming-update-villeneuve/',
        publishedAt: now - 9 * hr
      },
      {
        id: '__ainews__sector_bollywood_1',
        categoryKey: 'bollywood',
        title: 'Shah Rukh Khan and Sujoy Ghosh’s Action Thriller "King" Mounts Massive International Stunt Schedule',
        body: [
          'Red Chillies Entertainment has assembled an international team of stunt coordinators across Europe and Mumbai for Shah Rukh Khan’s gritty new action drama "King", co-starring Suhana Khan and Abhishek Bachchan as a formidable antagonist. Unlike glossy espionage spectacles, the film leans into raw, grounded hand-to-hand choreography and high-speed urban chases.',
          'Insiders close to the production note that Siddharth Anand is overseeing the large-scale action blocks while director Sujoy Ghosh anchors the taut emotional cat-and-mouse narrative. Custom anamorphic lenses and practical pyrotechnics are being used to give every set-piece a visceral theatrical punch.',
          'Trade analysts across India and the diaspora already rank "King" as Bollywood’s hottest upcoming theatrical juggernaut, with overseas distribution rights commanding record advances.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&q=80',
        topic: 'Bollywood Cinema',
        topicTags: ['Bollywood Cinema', 'Cinema & Film'],
        sourceName: 'Bollywood Hungama',
        linkUrl: 'https://www.bollywoodhungama.com/news/bollywood/shah-rukh-khan-king-international-action-schedule/',
        publishedAt: now - 3 * hr
      },
      {
        id: '__ainews__sector_bollywood_2',
        categoryKey: 'bollywood',
        title: 'Ranbir Kapoor, Sai Pallavi & Yash’s Magnum Opus "Ramayana" Completes Epic IMAX Battle Sequences',
        body: [
          'Director Nitesh Tiwari and Oscar-winning VFX studio DNEG have wrapped a landmark filming block for Part One of the pan-India cinematic adaptation starring Ranbir Kapoor as Lord Rama, Sai Pallavi as Sita, and Yash as Ravana. Filmed specifically for IMAX auditoriums, the production combines sprawling physical palace sets in Mumbai with cutting-edge virtual production volumes.',
          'In a historic musical collaboration, Academy Award winners Hans Zimmer and A.R. Rahman are co-composing the orchestral and classical Indian score, blending ancient Vedic instrumentation with thunderous cinematic brass.',
          'Exhibitors across India, North America, and the UK expect the two-part epic to redefine the global scale of Indian cinema.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1570168007204-dfb528c6958f?auto=format&fit=crop&w=1200&q=80',
        topic: 'Bollywood Cinema',
        topicTags: ['Bollywood Cinema', 'Cinema & Film'],
        sourceName: 'Indian Express Bollywood',
        linkUrl: 'https://indianexpress.com/section/entertainment/bollywood/ramayana-ranbir-kapoor-yash-imax-schedule/',
        publishedAt: now - 11 * hr
      },
      {
        id: '__ainews__sector_marvel_1',
        categoryKey: 'marvel',
        title: 'Marvel Studios’ "Avengers: Doomsday" Unveils Practical Latveria Sets as Russo Brothers Tease Robert Downey Jr.’s Doctor Doom',
        body: [
          'Joe and Anthony Russo are building massive physical castle interiors and forge environments at Pinewood Studios as Robert Downey Jr. steps into the armor of Victor Von Doom for Marvel Studios’ "Avengers: Doomsday". Kevin Feige confirmed that the Fantastic Four, the X-Men, and Earth’s Mightiest Heroes will collide directly with Doom’s sovereign vision for the multiverse.',
          'Rather than relying on digital helmets, Marvel’s legacy effects team has fabricated multiple hand-forged titanium-alloy masks and cloaks so Downey’s physical performance carries the same tactile weight that made Infinity War and Endgame cultural landmarks.',
          'Screenwriter Stephen McFeely structured the screenplay around Victor Von Doom as the central protagonist of the narrative—similar to how Thanos drove Infinity War—setting the stage for "Avengers: Secret Wars".'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1635805737707-575885ab0820?auto=format&fit=crop&w=1200&q=80',
        topic: 'Marvel & MCU',
        topicTags: ['Marvel & MCU'],
        sourceName: 'Marvel & Collider',
        linkUrl: 'https://collider.com/avengers-doomsday-doctor-doom-russo-brothers-set-update/',
        publishedAt: now - 1.5 * hr
      },
      {
        id: '__ainews__sector_marvel_2',
        categoryKey: 'marvel',
        title: 'Spider-Man: Brand New Day Locks Street-Level MCU Crossover Before Avengers: Secret Wars',
        body: [
          'Tom Holland and director Destin Daniel Cretton are bringing high-velocity practical wirework and rooftop stunt choreography back to the streets of New York for "Spider-Man: Brand New Day". Following the memory-wiping finale of No Way Home, Peter Parker operates entirely on his own with a hand-stitched classic red-and-blue suit.',
          'Stunt coordinators from Shang-Chi have designed continuous single-take combat sequences that showcase Spider-Man’s agility and spider-sense in tight urban environments alongside key Marvel street-level heroes.',
          'Fans have praised Marvel Studios’ decision to ground Peter’s emotional journey before he is pulled into the cosmic battlefields of Avengers: Doomsday.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1608889175123-8ee362201f81?auto=format&fit=crop&w=1200&q=80',
        topic: 'Marvel & MCU',
        topicTags: ['Marvel & MCU'],
        sourceName: 'Marvel Insider',
        linkUrl: 'https://www.hollywoodreporter.com/movies/movie-news/spider-man-4-marvel-brand-new-day-update/',
        publishedAt: now - 7 * hr
      },
      {
        id: '__ainews__sector_facts_1',
        categoryKey: 'facts',
        title: 'Mind-Blowing Fact: Sharks Are Older Than Both Saturn’s Rings and Trees on Planet Earth',
        body: [
          'When we picture ancient history, trees and Saturn’s iconic rings feel like permanent fixtures of nature. Yet paleontological fossil scales prove that sharks have been swimming in Earth’s oceans for roughly 450 million years, whereas the earliest true tree species (Archaeopteris) did not evolve until about 350 million years ago—giving sharks a 100-million-year head start.',
          'Even more astonishing is data from NASA’s Cassini spacecraft, which measured the mass and micrometeoroid darkening of Saturn’s rings. Astrophysicists concluded that Saturn’s bright icy rings formed between 10 million and 100 million years ago when an icy moon was torn apart by gravity—meaning dinosaurs and sharks swam under a sky where Saturn had no rings at all.',
          'Having survived four of the "Big Five" mass extinction events—including the Permian-Triassic "Great Dying" that wiped out 96% of marine species—sharks remain one of evolution’s most resilient masterpieces.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1560275619-4662e36fa65c?auto=format&fit=crop&w=1200&q=80',
        topic: 'Mind-Blowing Facts',
        topicTags: ['Mind-Blowing Facts'],
        sourceName: 'Smithsonian Facts',
        linkUrl: 'https://www.smithsonianmag.com/smart-news/sharks-older-than-trees-and-saturns-rings/',
        publishedAt: now - 4 * hr
      },
      {
        id: '__ainews__sector_facts_2',
        categoryKey: 'facts',
        title: 'Bizarre Fact: A Single Teaspoon of Neutron Star Material Weighs More Than Every Car on Earth Combined',
        body: [
          'Atoms are 99.9999999% empty space—if the nucleus of a hydrogen atom were the size of a marble on the 50-yard line of a football stadium, its electrons would be buzzing outside the stadium’s upper deck. When a giant star goes supernova and collapses into a neutron star, gravity crushes all of that empty space out of existence.',
          'The result is a sphere roughly 20 kilometers (12 miles) wide—the size of Manhattan—packing more mass than our entire Sun. A single sugar-cube or teaspoon of neutron star matter weighs approximately 4 billion tons on Earth, heavier than Mount Everest or every automobile ever manufactured by humanity.',
          'Some neutron stars, known as millisecond pulsars, also spin at up to 716 rotations per second—faster than a kitchen blender blade—while whipping magnetic fields trillions of times stronger than Earth’s.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1462331940025-496dfbfc7564?auto=format&fit=crop&w=1200&q=80',
        topic: 'Mind-Blowing Facts',
        topicTags: ['Mind-Blowing Facts'],
        sourceName: 'Cosmic Facts & Trivia',
        linkUrl: 'https://www.nasa.gov/universe/neutron-stars-extreme-density-facts/',
        publishedAt: now - 12 * hr
      },
      {
        id: '__ainews__sector_science_1',
        categoryKey: 'science',
        title: 'James Webb Space Telescope Detects Carbon-Rich Atmosphere Molecules Around Habitable-Zone Super-Earth',
        body: [
          'Astronomers using the James Webb Space Telescope’s Near-Infrared Spectrograph (NIRSpec) have captured the sharpest transmission spectrum yet of a temperate sub-Neptune/super-Earth orbiting within its star’s habitable zone. By analyzing starlight filtered through the planet’s upper atmosphere during transit, researchers confirmed strong absorption bands of methane and carbon dioxide alongside water vapor.',
          'Crucially, the ratio of carbon molecules to scarce ammonia points toward a deep liquid water ocean beneath a hydrogen-rich atmosphere—a class of worlds astronomers call "Hycean" planets.',
          'Follow-up transit observations scheduled over the coming months will test for dimethyl sulfide and other disequilibrium gases that on Earth are produced almost exclusively by marine life.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=1200&q=80',
        topic: 'Science & Discovery',
        topicTags: ['Science & Discovery'],
        sourceName: 'NASA & ScienceDaily',
        linkUrl: 'https://www.nasa.gov/missions/webb/jwst-exoplanet-atmosphere-discovery/',
        publishedAt: now - 2.5 * hr
      },
      {
        id: '__ainews__sector_games_1',
        categoryKey: 'games',
        title: 'Grand Theft Auto VI Technical Breakdown: How Rockstar’s RAGE 9 Engine Simulates Living Vice City Crowds & Water Physics',
        body: [
          'Rockstar Games’ overhaul of its proprietary RAGE 9 engine for Grand Theft Auto VI represents a generational leap in open-world simulation across Leonida and Vice City. Technical analysis reveals a unified ray-traced global illumination pipeline running alongside a physically based ocean and wake solver that calculates real-time surf, boat displacement, and storm surges.',
          'Unlike previous open-world titles where pedestrians spawn with simple walk loops, GTA VI pairs procedural animation blending with localized AI behavior trees—allowing hundreds of beachgoers, traffic drivers, and nightlife crowds to react dynamically to weather shifts, music, and player chaos.',
          'Console hardware architects note that streaming such dense asset variety without loading screens pushes custom SSD decompression hardware to its absolute limits.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1511512578047-dfb367046420?auto=format&fit=crop&w=1200&q=80',
        topic: 'Gaming & Esports',
        topicTags: ['Gaming & Esports'],
        sourceName: 'Polygon Gaming',
        linkUrl: 'https://www.polygon.com/gaming/gta-6-rage-9-engine-physics-vice-city-breakdown/',
        publishedAt: now - 1.8 * hr
      },
      {
        id: '__ainews__sector_games_2',
        categoryKey: 'games',
        title: 'Nintendo Switch 2 & Next-Gen Handheld Showdown: Custom NVIDIA DLSS Upscaling Tested in Open-World Titles',
        body: [
          'Hands-on technical benchmarks of next-generation portable gaming hardware demonstrate how hardware-accelerated AI upscaling has transformed handheld gaming. By rendering internal frames at 540p or 720p and reconstructing sharp edges via dedicated Tensor cores, demanding third-party engines maintain locked 60fps frame rates at a fraction of traditional wattage.',
          'Developers porting flagship RPGs and action titles noted that expanded 12GB LPDDR5X memory bandwidth eliminates the texture pop-in that plagued earlier portable consoles.',
          'With magnetic hall-effect controllers and high-refresh VRR displays becoming standard, portable gaming is rapidly closing the visual gap with living-room consoles.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?auto=format&fit=crop&w=1200&q=80',
        topic: 'Gaming & Esports',
        topicTags: ['Gaming & Esports'],
        sourceName: 'GameSpot',
        linkUrl: 'https://www.gamespot.com/articles/next-gen-handheld-dlss-ray-tracing-performance/',
        publishedAt: now - 8 * hr
      },
      {
        id: '__ainews__sector_hotties_1',
        categoryKey: 'hotties',
        title: 'Red Carpet Hotties: Sydney Sweeney, Ana de Armas & Zendaya Turn Heads in Jaw-Dropping Couture at Global Premiere Gala',
        body: [
          'Flashbulbs went into overdrive this week as Sydney Sweeney, Ana de Armas, and Zendaya dominated the global premiere red carpet in back-to-back showstopping couture looks that immediately set social media ablaze. Sweeney channeled classic bombshell glamour in a custom liquid-silver corseted gown, while Ana de Armas stunned in a daring velvet high-slit silhouette.',
          'Stylists behind the scenes revealed that each look took over 400 hours of hand-beading in Paris and Milan ateliers, blending vintage Hollywood siren aesthetics with bold modern tailoring. Within minutes of their arrival, high-resolution portrait reels racked up tens of millions of views across fashion and pop-culture feeds.',
          'Fashion editors hailed the evening as an instant hall-of-fame red carpet moment, proving once again why this trio reigns supreme as cinema’s ultimate style and glamour icons.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=1200&q=80',
        topic: 'Hotties & Glamour Icons',
        topicTags: ['Hotties & Glamour Icons'],
        sourceName: 'Vogue & Page Six Glamour',
        linkUrl: 'https://pagesix.com/style/red-carpet-glamour-sydney-sweeney-ana-de-armas-zendaya-couture/',
        publishedAt: now - 1.2 * hr
      },
      {
        id: '__ainews__sector_hotties_2',
        categoryKey: 'hotties',
        title: 'Bollywood & Global Glamour Icons: Deepika Padukone, Disha Patani & Kiara Advani Set Temperature Soaring in High-Fashion Editorial',
        body: [
          'Bollywood’s reigning glamour queens—Deepika Padukone, Disha Patani, and Kiara Advani—have set the internet on fire with a breathtaking new high-fashion editorial and runway showcase. Shot on location with dramatic golden-hour lighting, the feature pairs shimmering sculpted resort wear with bold haute couture.',
          'Disha Patani’s effortlessly toned athletic aesthetic and Kiara Advani’s sleek backless emerald couture look dominated trending charts within hours, while Deepika Padukone commanded the international spotlight in custom Cartier jewels and structured monochrome tailoring.',
          'Pop-culture commentators note that the crossover appeal of Indian cinema’s top stars at global fashion weeks and luxury houses has never been hotter.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=1200&q=80',
        topic: 'Hotties & Glamour Icons',
        topicTags: ['Hotties & Glamour Icons'],
        sourceName: 'GQ & Vogue Glamour',
        linkUrl: 'https://www.vogue.com/article/bollywood-glamour-icons-high-fashion-photoshoot/',
        publishedAt: now - 5.5 * hr
      },
      {
        id: '__ainews__sector_science_2',
        categoryKey: 'science',
        title: 'CERN Large Hadron Collider & Tokamak Fusion Reactors Hit Record Magnetic Plasma Confinement Milestone',
        body: [
          'Experimental physicists working on next-generation high-temperature superconducting (HTS) magnets have achieved a record continuous plasma confinement duration inside a compact spherical tokamak reactor. By stabilizing edge-localized plasma instabilities with real-time magnetic feedback loops, the team sustained temperatures exceeding 100 million degrees Celsius.',
          'Simultaneously, particle detectors at CERN recorded ultra-rare heavy quark decays that test the outer boundaries of the Standard Model of particle physics.',
          'Together, these breakthroughs accelerate the timeline for grid-scale commercial net-positive fusion energy in the 2030s.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1507413245164-6160d8298b31?auto=format&fit=crop&w=1200&q=80',
        topic: 'Science & Discovery',
        topicTags: ['Science & Discovery'],
        sourceName: 'Nature & CERN Science',
        linkUrl: 'https://www.nature.com/articles/fusion-plasma-confinement-milestone/',
        publishedAt: now - 6.2 * hr
      },
      {
        id: '__ainews__sector_ai_1',
        categoryKey: 'ai',
        title: 'Frontier Multi-Agent Reasoning Models Achieve Autonomous Full-Repository Software Verification & Synthesis',
        body: [
          'AI research labs have unveiled a new generation of test-time compute reasoning architectures capable of navigating, refactoring, and formally verifying multi-million-line codebases autonomously. Rather than predicting single tokens in isolation, the system spawns parallel verifier agents that execute unit tests and symbolic proofs before committing any patch.',
          'Across SWE-bench Verified and live open-source maintainer benchmarks, the multi-agent architecture resolved over 74% of complex multi-file systems bugs without human intervention.',
          'Enterprise engineering leaders report that shifting from autocomplete assistants to autonomous verification pipelines is cutting production regression rates in half.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1677442136019-21780ecad995?auto=format&fit=crop&w=1200&q=80',
        topic: 'AI & LLMs',
        topicTags: ['AI & LLMs'],
        sourceName: 'MIT Tech Review AI',
        linkUrl: 'https://www.technologyreview.com/artificial-intelligence/frontier-reasoning-agents/',
        publishedAt: now - 1.4 * hr
      },
      {
        id: '__ainews__sector_ai_2',
        categoryKey: 'ai',
        title: 'Open-Weight Multimodal Vision-Language Models Now Run Real-Time Voice & Video Reasoning Locally on NPU Laptops',
        body: [
          'A major breakthrough in 4-bit quantization-aware training and sparse mixture-of-experts (MoE) routing has enabled 30-billion-parameter multimodal models to stream real-time voice and video understanding directly on consumer laptop NPUs with zero cloud latency.',
          'Because only 3 billion active parameters fire per token, memory bandwidth requirements drop by 78% while preserving frontier-class OCR, chart reasoning, and live coding accuracy.',
          'Privacy-focused developers and hospitals are rapidly adopting local multimodal inference to keep sensitive audio and document streams entirely on-device.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&w=1200&q=80',
        topic: 'AI & LLMs',
        topicTags: ['AI & LLMs'],
        sourceName: 'Ars Technica AI',
        linkUrl: 'https://arstechnica.com/ai/open-weight-multimodal-models-local-npu/',
        publishedAt: now - 4.8 * hr
      },
      {
        id: '__ainews__sector_tech_1',
        categoryKey: 'tech',
        title: 'TSMC 2nm Gate-All-Around Nanosheet Silicon Enters High-Volume Trial Production for Next-Gen Flagship Processors',
        body: [
          'Semiconductor fabrication has officially crossed into the Gate-All-Around (GAA) nanosheet era as 2-nanometer wafer lines reach target yield thresholds ahead of mass volume ramp. By wrapping the gate electrode completely around horizontal silicon nanosheets, engineers have virtually eliminated sub-threshold current leakage at sub-1-volt operating states.',
          'Chip architects report up to a 15% instructions-per-clock speed boost at identical power—or a 30% power reduction at equivalent clock speeds—compared to 3nm FinFET silicon.',
          'Both mobile flagship SoCs and hyperscale data-center accelerators have locked in initial wafer capacity for upcoming hardware launches.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1518770660439-4636190af475?auto=format&fit=crop&w=1200&q=80',
        topic: 'Tech & Chips',
        topicTags: ['Tech & Chips'],
        sourceName: 'AnandTech & The Verge',
        linkUrl: 'https://www.theverge.com/tech/tsmc-2nm-gaa-nanosheet-silicon-production/',
        publishedAt: now - 3.2 * hr
      },
      {
        id: '__ainews__sector_tech_2',
        categoryKey: 'tech',
        title: 'Solid-State Silicon-Anode Batteries & Tandem OLED Displays Redefine Ultra-Thin Flagship Hardware Engineering',
        body: [
          'Hardware manufacturers are pairing high-density silicon-carbon anode batteries with dual-layer tandem OLED panels to pack 6,500mAh+ energy capacity into chassis thinner than 7.5 millimeters. By replacing pure graphite anodes with nanostructured silicon-carbon composites, volumetric energy density jumps by more than 22% without increasing thermal swell.',
          'Combined with tandem OLED stacks that double luminous efficiency while cutting display power draw by 35%, next-generation phones and ultrabooks are achieving genuine multi-day battery endurance under heavy workloads.',
          'Teardown engineers call the combination the biggest leap in portable industrial design in over a decade.'
        ].join('\n\n'),
        imageUrl: 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?auto=format&fit=crop&w=1200&q=80',
        topic: 'Tech & Chips',
        topicTags: ['Tech & Chips'],
        sourceName: 'Wired Hardware',
        linkUrl: 'https://www.wired.com/story/silicon-carbon-batteries-tandem-oled-hardware/',
        publishedAt: now - 9.5 * hr
      }
    ];

    return rawSeeds.map(item => ({
      ...item,
      tag: 'news',
      alias: 'Paper Flow AI News',
      authorUsername: 'ai_news_desk',
      isAiNews: true,
      summarizedByAi: true,
      docType: 'ai_news',
      aiAttribution: 'Summarized by AI',
      linkTitle: `${item.sourceName}: ${item.title}`.slice(0, 96),
      createdAt: item.publishedAt,
      ts: item.publishedAt
    }));
  }

  // Rigid 1-to-1 category classifier: classifies each story into ONE primary categoryKey based on explicit categoryKey, source/domain, and headline (never body filler text)
  function getRigidNewsCategoryKey(post) {
    if (!post) return 'tech';
    const headline = String(post.title || '').trim();
    const src = `${post.sourceName || ''} ${post.linkUrl || ''}`.toLowerCase();
    const postId = String(post.id || '');

    // 1. Check deterministic sector seed IDs first
    const idMatch = postId.match(/^__ainews__sector_([a-z]+)_/i);
    if (idMatch && idMatch[1]) {
      return idMatch[1].toLowerCase();
    }

    // 2. Explicit Marvel/MCU headline or source always resolves to 'marvel'
    if (
      /\b(marvel|mcu|avengers|spider-man|spiderman|x-men|wolverine|deadpool|doctor doom|fantastic four|daredevil|kevin feige|iron man|captain america|thor|black panther|guardians of the galaxy|secret wars|doomsday|shang-chi|blade|mutants)\b/i.test(
        headline
      ) ||
      /collider\.com\/tag\/marvel|marvel/i.test(src)
    ) {
      return 'marvel';
    }

    // 3. Explicit server-assigned categoryKey
    const validKeys = new Set([
      'hollywood',
      'bollywood',
      'cinema',
      'marvel',
      'facts',
      'science',
      'games',
      'hotties',
      'ai',
      'tech'
    ]);
    const explicitKey = String(post.categoryKey || '').trim().toLowerCase();
    if (post.isCustomDeveloperSource && validKeys.has(explicitKey)) {
      return explicitKey;
    }
    if (validKeys.has(explicitKey) && explicitKey !== 'tech') {
      return explicitKey;
    }

    // 4. Publisher / Domain strict routing
    if (/bollywoodhungama|indianexpress\.com\/section\/entertainment\/bollywood|filmfare|pinkvilla/i.test(src)) {
      return 'bollywood';
    }
    if (/pagesix\.com|vogue\.com|gq\.com|elle\.com|harpersbazaar\.com|cosmopolitan\.com/i.test(src)) {
      return 'hotties';
    }
    if (/variety\.com|hollywoodreporter\.com|deadline\.com|indiewire\.com/i.test(src)) {
      return 'hollywood';
    }
    if (/polygon\.com|gamespot\.com|ign\.com|kotaku\.com|eurogamer\.net|pcgamer\.com/i.test(src)) {
      return 'games';
    }
    if (/smithsonianmag\.com|cosmic facts|atlasobscura\.com|mentalfloss\.com/i.test(src)) {
      return 'facts';
    }
    if (/sciencedaily\.com|nasa\.gov|space\.com|nature\.com|newscientist\.com|phys\.org/i.test(src)) {
      return 'science';
    }

    // 5. Primary topic tag (first tag only)
    const firstTag = String((Array.isArray(post.topicTags) && post.topicTags[0]) || post.topic || '').toLowerCase();
    if (firstTag.includes('marvel')) return 'marvel';
    if (firstTag.includes('bollywood')) return 'bollywood';
    if (firstTag.includes('hotties') || firstTag.includes('glamour')) return 'hotties';
    if (firstTag.includes('hollywood')) return 'hollywood';
    if (firstTag.includes('gaming') || firstTag.includes('esports')) return 'games';
    if (firstTag.includes('fact')) return 'facts';
    if (firstTag.includes('science') || firstTag.includes('discovery')) return 'science';

    // 6. Strict headline-only matching (never full body text)
    if (
      /\b(bollywood|shah rukh|srk|salman khan|aamir khan|ranbir kapoor|deepika padukone|alia bhatt|priyanka chopra|hrithik roshan|karan johar|yrf|ramayana|sai pallavi|sujoy ghosh|pathaan|jawan|tollywood)\b/i.test(
        headline
      )
    ) {
      return 'bollywood';
    }
    if (
      /\b(hotties|red carpet|glamour icon|bombshell|supermodel|vogue|met gala|fashion week|sydney sweeney|ana de armas|disha patani|kiara advani|couture gown|photoshoot)\b/i.test(
        headline
      )
    ) {
      return 'hotties';
    }
    if (
      /\b(hollywood|oscars|academy award|box office|christopher nolan|denis villeneuve|dune messiah|scorsese|tarantino|warner bros|universal pictures|paramount|a24|imax|cannes|timothée chalamet|zendaya)\b/i.test(
        headline
      )
    ) {
      return 'hollywood';
    }
    if (
      /\b(gta|grand theft auto|playstation|ps5|ps6|xbox|nintendo switch|steam deck|elden ring|zelda|call of duty|fortnite|valorant|esports|rockstar games|unreal engine|game engine|gaming)\b/i.test(
        headline
      )
    ) {
      return 'games';
    }
    if (
      /\b(mind-blowing fact|bizarre fact|did you know|weird history|sharks are older|teaspoon of neutron star|guinness record|ancient mystery)\b/i.test(
        headline
      )
    ) {
      return 'facts';
    }
    if (
      /\b(nasa|james webb|jwst|exoplanet|astrophysics|black hole|supernova|quantum physics|nuclear fusion|crispr|paleontology|archaeology|cern|particle accelerator|space telescope)\b/i.test(
        headline
      )
    ) {
      return 'science';
    }
    if (
      /\b(ai|llm|gpt|chatgpt|claude|gemini|openai|anthropic|deepseek|llama|mistral|qwen|neural net|machine learning|deepmind|copilot|agentic|diffusion model|transformer|fine-tuning|reasoning model)\b/i.test(
        headline
      ) ||
      firstTag.includes('llm') ||
      firstTag.includes('ai ')
    ) {
      return 'ai';
    }

    return 'tech';
  }

  function getNewsItemSectors(post) {
    const primaryKey = getRigidNewsCategoryKey(post);
    if (primaryKey === 'hollywood' || primaryKey === 'bollywood') {
      return [primaryKey, 'cinema'];
    }
    return [primaryKey];
  }

  function doesPostMatchNewsSector(post, sectorKey) {
    const primaryKey = getRigidNewsCategoryKey(post);
    // Hotties (18+) content MUST NEVER leak into the general news feed or other sectors whatsoever!
    if (primaryKey === 'hotties') {
      return sectorKey === 'hotties';
    }
    if (!sectorKey || sectorKey === 'all_news') return true;
    if (sectorKey === 'cinema') {
      return primaryKey === 'cinema' || primaryKey === 'hollywood' || primaryKey === 'bollywood';
    }
    return primaryKey === sectorKey;
  }

  function getNewsSectorMeta(sectorKey) {
    if (!sectorKey || sectorKey === 'all_news') {
      return {
        key: 'all_news',
        label: 'All News Categories',
        shortLabel: 'All News',
        dotClass: 'dot-sector-all_news'
      };
    }
    return NEWS_SECTOR_DEFINITIONS.find(s => s.key === sectorKey) || {
      key: 'all_news',
      label: 'All News Categories',
      shortLabel: 'All News',
      dotClass: 'dot-sector-all_news'
    };
  }

  DEFAULT_CLIENT_NEWS_BANNERS = [
    'https://images.unsplash.com/photo-1519389950473-47ba0277781c?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1200&q=80',
    'https://images.unsplash.com/photo-1504639725590-34d0984388bd?auto=format&fit=crop&w=1200&q=80'
  ];

  GUARANTEED_SVG_NEWS_BANNER = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">' +
    '<defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">' +
    '<stop offset="0%" stop-color="#1a1209"/><stop offset="50%" stop-color="#2c1d12"/><stop offset="100%" stop-color="#c84b2f"/>' +
    '</linearGradient></defs>' +
    '<rect width="1200" height="630" fill="url(#g)"/>' +
    '<circle cx="980" cy="140" r="220" fill="rgba(255,255,255,0.05)"/>' +
    '<circle cx="200" cy="520" r="280" fill="rgba(200,75,47,0.14)"/>' +
    '<text x="80" y="320" fill="#f5efe6" font-family="Georgia, serif" font-size="54" font-weight="bold">Paper Flow · Editorial Briefing</text>' +
    '<text x="80" y="385" fill="#d9cbb8" font-family="monospace" font-size="26">VERIFIED COVERAGE ACROSS TECH, CINEMA, SCIENCE &amp; CULTURE</text>' +
    '</svg>'
  );

  function isReliableClientImageUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false;
    const trimmed = urlStr.trim();
    if (!trimmed.startsWith('https://')) return false;
    if (/favicon|logo|avatar|icon|pixel|tracker|spacer|1x1|badge|button|banner-ad|feedburner|gravatar|wp-emoji|smilies|sprite|spinner|loading|\.svg(?:$|\?)/i.test(trimmed)) {
      return false;
    }
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      return Boolean(host && host.includes('.'));
    } catch (e) {
      return false;
    }
  }

  function extractClientWikiSearchQuery(title = '') {
    const clean = String(title || '')
      .replace(/^(?:Mind-Blowing Fact|Bizarre Fact|Red Carpet Hotties|Bollywood & Global Glamour Icons)\s*:\s*/i, '')
      .replace(/['"“”‘’]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const priorityMap = [
      ['christopher nolan', 'Christopher Nolan'],
      ['dune messiah', 'Timothée Chalamet'],
      ['denis villeneuve', 'Denis Villeneuve'],
      ['shah rukh khan', 'Shah Rukh Khan'],
      ['ramayana', 'Ranbir Kapoor'],
      ['ranbir kapoor', 'Ranbir Kapoor'],
      ['avengers: doomsday', 'Robert Downey Jr.'],
      ['doctor doom', 'Robert Downey Jr.'],
      ['spider-man', 'Tom Holland'],
      ['tom holland', 'Tom Holland'],
      ['sharks are older', 'Great white shark'],
      ['neutron star', 'Neutron star'],
      ['james webb space telescope', 'James Webb Space Telescope'],
      ['jwst', 'James Webb Space Telescope'],
      ['grand theft auto', 'Grand Theft Auto'],
      ['nintendo switch', 'Nintendo Switch'],
      ['sydney sweeney', 'Sydney Sweeney'],
      ['ana de armas', 'Ana de Armas'],
      ['zendaya', 'Zendaya'],
      ['deepika padukone', 'Deepika Padukone'],
      ['disha patani', 'Disha Patani'],
      ['kiara advani', 'Kiara Advani']
    ];
    const lower = clean.toLowerCase();
    for (const [needle, q] of priorityMap) {
      if (lower.includes(needle)) return q;
    }
    const stop = new Set([
      'the', 'and', 'for', 'with', 'from', 'into', 'over', 'after', 'before', 'under', 'about',
      'amid', 'how', 'why', 'what', 'when', 'where', 'who', 'new', 'next', 'first', 'latest',
      'update', 'news', 'report', 'reveals', 'unveils', 'shares', 'locks', 'completes', 'tested',
      'breakdown', 'showdown', 'fact', 'facts', 'bizarre', 'mind-blowing', 'global', 'massive'
    ]);
    const words = clean
      .split(/[^A-Za-z0-9-]+/)
      .filter(w => w.length >= 3 && !stop.has(w.toLowerCase()));
    return words.slice(0, 4).join(' ') || clean.slice(0, 42);
  }

  function resolveNewsBannerInfo(post) {
    const title = String(post?.title || '');
    const postId = String(post?.id || title);
    const rigidKey = getRigidNewsCategoryKey(post);
    const primarySector = NEWS_SECTOR_DEFINITIONS.find(s => s.key === rigidKey) || NEWS_SECTOR_DEFINITIONS[NEWS_SECTOR_DEFINITIONS.length - 1];
    const matchedTopic = primarySector ? primarySector.shortLabel : ((Array.isArray(post?.topicTags) && post.topicTags[0]) || post?.topic || 'News');
    const pool = (primarySector && Array.isArray(primarySector.urls) && primarySector.urls.length > 0)
      ? primarySector.urls
      : DEFAULT_CLIENT_NEWS_BANNERS;

    let hash = 0;
    const seedStr = `${postId}|${title}`;
    for (let i = 0; i < seedStr.length; i++) {
      hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
    }

    // Deduplicate fallback images across cards so no two cards share an identical image
    let fallbackUrl = assignedCardBannerByPostId.get(postId) || '';
    if (!fallbackUrl) {
      for (let offset = 0; offset < pool.length; offset++) {
        const candidate = pool[(hash + offset) % pool.length];
        if (!usedFallbackBannerUrls.has(candidate)) {
          fallbackUrl = candidate;
          usedFallbackBannerUrls.add(candidate);
          break;
        }
      }
      if (!fallbackUrl) {
        fallbackUrl = `${pool[hash % pool.length]}&sig=${hash % 997}`;
        usedFallbackBannerUrls.add(fallbackUrl);
      }
      assignedCardBannerByPostId.set(postId, fallbackUrl);
    }

    const directImg = String(post?.imageUrl || '').trim();
    const cachedVerified = clientVerifiedTopicImageCache.get(`${post?.id || ''}:${extractClientWikiSearchQuery(title).toLowerCase()}`);
    let bannerUrl = fallbackUrl;
    if (cachedVerified && isReliableClientImageUrl(cachedVerified)) {
      bannerUrl = cachedVerified;
    } else if (isReliableClientImageUrl(directImg) && !directImg.includes('images.unsplash.com')) {
      bannerUrl = directImg;
      assignedCardBannerByPostId.set(postId, directImg);
    }

    return {
      bannerUrl,
      fallbackUrl,
      svgFallbackUrl: GUARANTEED_SVG_NEWS_BANNER,
      topicLabel: matchedTopic,
      sectorKey: rigidKey
    };
  }

  function parseRss2JsonDateMs(rawDate) {
    const str = String(rawDate || '').trim();
    if (!str) return Date.now();
    // rss2json returns "YYYY-MM-DD HH:MM:SS" in UTC
    const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)
      ? str.replace(' ', 'T') + 'Z'
      : str;
    const ms = Date.parse(isoCandidate);
    if (!Number.isFinite(ms) || ms <= 0) return Date.now();
    return ms > Date.now() + 5 * 60 * 1000 ? Date.now() : ms;
  }

  function stripHtmlClient(raw) {
    return String(raw || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function fetchDirectPublicAiNewsFallback() {
    const collected = [];
    const seenUrls = new Set();
    const seenTitles = new Set();
    const liveCountByCategory = {};
    const tenDaysCutoff = Date.now() - NEWS_TEN_DAYS_MS;

    const pushUniqueLiveItem = (item) => {
      if (!item || !item.title || !item.linkUrl) return;
      const normUrl = String(item.linkUrl).trim().toLowerCase();
      const normTitle = String(item.title).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 56);
      if (seenUrls.has(normUrl) || (normTitle && seenTitles.has(normTitle))) return;
      seenUrls.add(normUrl);
      if (normTitle) seenTitles.add(normTitle);
      const cat = item.categoryKey || getRigidNewsCategoryKey(item);
      liveCountByCategory[cat] = (liveCountByCategory[cat] || 0) + 1;
      collected.push({ ...item, categoryKey: cat });
    };

    // Fetch live multi-sector feeds directly via CORS-enabled rss2json + HN + Dev.to
    const directRssFeeds = [
      { categoryKey: 'tech', sourceName: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
      { categoryKey: 'ai', sourceName: 'TechCrunch AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
      { categoryKey: 'hollywood', sourceName: 'Variety', url: 'https://variety.com/feed/' },
      { categoryKey: 'bollywood', sourceName: 'Indian Express Bollywood', url: 'https://indianexpress.com/section/entertainment/bollywood/feed/' },
      { categoryKey: 'marvel', sourceName: 'Marvel & MCU Wire', url: 'https://news.google.com/rss/search?q=(Marvel+Studios+OR+MCU+OR+Avengers)+when:7d&hl=en-US&gl=US&ceid=US:en' },
      { categoryKey: 'games', sourceName: 'GameSpot News', url: 'https://www.gamespot.com/feeds/news/' },
      { categoryKey: 'science', sourceName: 'Live Science', url: 'https://www.livescience.com/feeds/all' },
      { categoryKey: 'facts', sourceName: 'Smithsonian Smart News', url: 'https://www.smithsonianmag.com/rss/smart-news/' },
      { categoryKey: 'hotties', sourceName: 'Page Six', url: 'https://pagesix.com/feed/' }
    ];

    try {
      const rssPromises = directRssFeeds.map(async (feed) => {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 5500) : null;
        try {
          const res = await fetch(`https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(feed.url)}`, {
            cache: 'no-store',
            signal: ctrl ? ctrl.signal : undefined
          });
          if (!res.ok) return { feed, items: [] };
          const data = await res.json();
          return { feed, items: (data && data.status === 'ok' && Array.isArray(data.items)) ? data.items : [] };
        } finally {
          if (timer) clearTimeout(timer);
        }
      });

      const [rssResults, hnRes, devAiRes] = await Promise.allSettled([
        Promise.allSettled(rssPromises),
        fetch(`https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>25,created_at_i>${Math.floor(tenDaysCutoff / 1000)}&hitsPerPage=12`, { cache: 'no-store' }),
        fetch(`https://dev.to/api/articles?tag=ai&per_page=8&t=${Date.now()}`, { cache: 'no-store' })
      ]);

      if (rssResults.status === 'fulfilled') {
        rssResults.value.forEach(entry => {
          if (entry.status !== 'fulfilled' || !entry.value) return;
          const { feed, items } = entry.value;
          items.slice(0, 7).forEach((art, idx) => {
            const url = String(art.link || '').trim();
            const rawClean = stripHtmlClient(art.title || '');
            const title = feed.url.includes('news.google.com')
              ? (rawClean.replace(/\s+-\s+[^-]{2,42}$/, '').trim() || rawClean)
              : rawClean;
            if (!url || !title || title.length < 10) return;
            const pubMs = parseRss2JsonDateMs(art.pubDate);
            if (pubMs < tenDaysCutoff) return;
            const descRaw = stripHtmlClient(art.description || art.content || '');
            const desc = descRaw.length > 420 ? descRaw.slice(0, 417) + '…' : descRaw;
            const imgUrl = String(art.thumbnail || (art.enclosure && (art.enclosure.link || art.enclosure.thumbnail)) || '').trim();
            const hashSeed = (url + '|' + title).toLowerCase();
            let h = 2166136261;
            for (let i = 0; i < hashSeed.length; i++) {
              h ^= hashSeed.charCodeAt(i);
              h = Math.imul(h, 16777619);
            }
            const detId = `__ainews__rss_${(h >>> 0).toString(16)}${feed.categoryKey.slice(0, 3)}`;
            const bannerInfo = resolveNewsBannerInfo({ id: detId, title, categoryKey: feed.categoryKey, imageUrl: imgUrl });
            const body = desc && desc.length > 45
              ? desc
              : `${title} — latest report covered by ${feed.sourceName}. Tap the source link below to read the full story.`;
            pushUniqueLiveItem({
              id: detId,
              title: title.slice(0, 118),
              body,
              imageUrl: bannerInfo.bannerUrl,
              tag: 'news',
              categoryKey: feed.categoryKey,
              topic: feed.sourceName,
              topicTags: [feed.sourceName],
              alias: 'Paper Flow AI News',
              isAiNews: true,
              summarizedByAi: true,
              docType: 'ai_news',
              aiAttribution: 'Summarized by AI',
              sourceName: feed.sourceName,
              linkUrl: url,
              linkTitle: `${feed.sourceName}: ${title}`.slice(0, 96),
              publishedAt: pubMs,
              createdAt: pubMs,
              ts: pubMs
            });
          });
        });
      }

      if (hnRes.status === 'fulfilled' && hnRes.value.ok) {
        const hnData = await hnRes.value.json();
        if (hnData && Array.isArray(hnData.hits)) {
          hnData.hits.forEach(hit => {
            const url = String(hit.url || '').trim();
            const title = String(hit.title || '').trim();
            if (!url || !title) return;
            const pubMs = hit.created_at_i ? hit.created_at_i * 1000 : Date.now();
            if (pubMs < tenDaysCutoff) return;
            const pts = Number(hit.points) || 35;
            const cmts = Number(hit.num_comments) || 12;
            const domain = formatHostname(url);
            const detId = `__ainews__hn_${hit.objectID || Math.random().toString(36).slice(2, 8)}`;
            const cat = getRigidNewsCategoryKey({ title, sourceName: domain, linkUrl: url });
            const bannerInfo = resolveNewsBannerInfo({ id: detId, title, categoryKey: cat });
            pushUniqueLiveItem({
              id: detId,
              title: title.slice(0, 118),
              body: `${title} is trending on Hacker News via ${domain} (${pts} points, ${cmts} comments). Tap the source link to read the full report.`,
              imageUrl: bannerInfo.bannerUrl,
              tag: 'news',
              categoryKey: cat,
              alias: 'Paper Flow AI News',
              isAiNews: true,
              summarizedByAi: true,
              docType: 'ai_news',
              aiAttribution: 'Summarized by AI',
              sourceName: domain,
              linkUrl: url,
              linkTitle: title.slice(0, 96),
              publishedAt: pubMs,
              createdAt: pubMs,
              ts: pubMs
            });
          });
        }
      }

      if (devAiRes.status === 'fulfilled' && devAiRes.value.ok) {
        const arr = await devAiRes.value.json();
        if (Array.isArray(arr)) {
          arr.forEach(art => {
            const url = String(art.url || art.canonical_url || '').trim();
            const title = String(art.title || '').trim();
            if (!url || !title || title.length < 10) return;
            const pubMs = Date.parse(art.published_timestamp || art.published_at || '') || Date.now();
            if (pubMs < tenDaysCutoff) return;
            const desc = String(art.description || title).trim();
            const coverImg = String(art.cover_image || art.social_image || '').trim();
            const hashSeed = (url + '|' + title).toLowerCase();
            let h = 2166136261;
            for (let i = 0; i < hashSeed.length; i++) {
              h ^= hashSeed.charCodeAt(i);
              h = Math.imul(h, 16777619);
            }
            const detId = `__ainews__devto_${(h >>> 0).toString(16)}${String(art.id || '').slice(0, 6)}`;
            const bannerInfo = resolveNewsBannerInfo({ id: detId, title, categoryKey: 'ai', imageUrl: coverImg });
            pushUniqueLiveItem({
              id: detId,
              title: title.slice(0, 118),
              body: desc,
              imageUrl: bannerInfo.bannerUrl,
              tag: 'news',
              categoryKey: 'ai',
              alias: 'Paper Flow AI News',
              isAiNews: true,
              summarizedByAi: true,
              docType: 'ai_news',
              aiAttribution: 'Summarized by AI',
              sourceName: 'Dev.to AI',
              linkUrl: url,
              linkTitle: title.slice(0, 96),
              publishedAt: pubMs,
              createdAt: pubMs,
              ts: pubMs
            });
          });
        }
      }
    } catch (e) {}

    // Only backfill static seeds for categories that received fewer than 2 live stories
    getClientGuaranteedMultiSectorPosts().forEach(seed => {
      const cat = getRigidNewsCategoryKey(seed);
      if ((liveCountByCategory[cat] || 0) >= 2) return;
      pushUniqueLiveItem({ ...seed, categoryKey: cat });
    });

    return collected.sort((a, b) => (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0));
  }

  activeNewsRefreshSeq = 0;
  window.fetchAndSyncAiTechNews = async function (forceRefresh = false) {
    if (isRefreshingAiNews && !forceRefresh) return;
    if (forceRefresh && typeof window.triggerHapticFeedback === 'function') {
      window.triggerHapticFeedback('tab');
    }
    if (forceRefresh && typeof window.resetLockedNewsScores === 'function') {
      window.resetLockedNewsScores();
    }
    const mySeq = ++activeNewsRefreshSeq;
    const shouldShowGlow = Boolean(forceRefresh || aiTechNewsItems.length === 0);
    isRefreshingAiNews = true;
    const startTs = Date.now();
    const refreshBtn = document.getElementById('btnRefreshAiNews');
    if (refreshBtn && shouldShowGlow) {
      refreshBtn.classList.add('is-refreshing');
    }

    try {
      const baseOrigin = getApiBaseOrigin();
      const userKeyParam = encodeURIComponent(getCanonicalNewsProfileKey());
      const topPrefs = getTopPreferredEntitiesForQuery(3);
      const prefsParam = topPrefs.length > 0 ? `&prefs=${encodeURIComponent(topPrefs.join(','))}` : '';
      const endpoint = `${baseOrigin}/api/ai-tech-news?user=${userKeyParam}${prefsParam}${forceRefresh ? `&refresh=1&t=${Date.now()}` : `&t=${Date.now()}`}`;
      let fetchedItems = null;
      let updatedTs = Date.now();

      try {
        const serverCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const serverTimer = serverCtrl ? setTimeout(() => serverCtrl.abort(), 5500) : null;
        let res = null;
        try {
          res = await fetch(endpoint, { cache: 'no-store', signal: serverCtrl ? serverCtrl.signal : undefined });
        } finally {
          if (serverTimer) clearTimeout(serverTimer);
        }
        if (res && res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.items) && data.items.length > 0) {
            fetchedItems = data.items;
            updatedTs = data.updatedAt || data.lastUpdated || Date.now();
            if (data.userProfile && typeof data.userProfile === 'object') {
              const serverProf = data.userProfile;
              userNewsDb.aiProfile = {
                ...(userNewsDb.aiProfile || {}),
                ...serverProf,
                preferredEntities: (Array.isArray(serverProf.preferredEntities) && serverProf.preferredEntities.length > 0)
                  ? serverProf.preferredEntities
                  : (userNewsDb.preferredEntities || []),
                entityWeights: (serverProf.entityWeights && Object.keys(serverProf.entityWeights).length > 0)
                  ? serverProf.entityWeights
                  : (userNewsDb.entityWeights || {})
              };
              saveUserNewsDbToLocal();
            }
          }
        }
      } catch (innerNetErr) {}

      // Smart client fallback when Cloud Run sleeps/fails (e.g. paperflow.hs.vc static hosting, APK, offline retry)
      if (!fetchedItems || fetchedItems.length === 0) {
        const fallbackItems = await fetchDirectPublicAiNewsFallback();
        if (fallbackItems.length > 0) {
          fetchedItems = fallbackItems;
          updatedTs = Date.now();
        } else if (aiTechNewsItems.length > 0) {
          aiNewsLastSyncWasFresh = false;
        }
      }

      if (fetchedItems && fetchedItems.length > 0) {
        // Preserve any starred items from previous aiTechNewsItems even if older than 10 days
        const preservedStarredMap = new Map();
        (aiTechNewsItems || []).forEach(oldItem => {
          if (oldItem && oldItem.id && isPostStarredByCurrentUser(oldItem.id)) {
            preservedStarredMap.set(oldItem.id, oldItem);
          }
        });

        const nextItems = fetchedItems
          .filter(item => isNewsWithin10DaysOrStarred(item))
          .map(item => {
            const pubMs = Number(item.publishedAt || item.createdAt || item.ts) || Date.now();
            const bInfo = resolveNewsBannerInfo(item);
            preservedStarredMap.delete(item.id);
            return {
              ...item,
              body: cleanRoboticNewsBodyClient(item.body || ''),
              imageUrl: bInfo.bannerUrl,
              tag: 'news',
              isAiNews: true,
              summarizedByAi: true,
              docType: 'ai_news',
              publishedAt: pubMs,
              createdAt: pubMs,
              ts: pubMs
            };
          });

        preservedStarredMap.forEach(starredItem => {
          nextItems.push(starredItem);
        });

        aiTechNewsItems = nextItems;
        hasSyncedNewsOnThisVisit = true;
        combinedNewsCacheSig = '';
        if (typeof window.resetLockedNewsScores === 'function') {
          window.resetLockedNewsScores();
        }

        aiNewsLastUpdated = updatedTs;
        aiNewsLastSyncWasFresh = true;
        try {
          localStorage.setItem(AI_NEWS_CACHE_KEY, JSON.stringify({
            updatedAt: aiNewsLastUpdated,
            items: aiTechNewsItems
          }));
        } catch (e) {}

        // News feed stays in server.js (/api/ai-tech-news), localStorage cache, and Phone Storage archive
        // (Zero Firebase Firestore load for news).

        if (forceRefresh) {
          analyzeUserNewsTasteWithAi(false).catch(() => {});
          showToast('✨ Synced live news across all categories!');
        }
        renderAll();
      } else if (forceRefresh) {
        renderAll();
        showToast('✨ Latest news feed is up to date!');
      }
    } catch (err) {
      if (forceRefresh) {
        showToast('Showing cached news stories.');
      }
    } finally {
      if (shouldShowGlow) {
        const elapsed = Date.now() - startTs;
        const minGlowMs = 450;
        if (elapsed < minGlowMs) {
          await new Promise(r => setTimeout(r, minGlowMs - elapsed));
        }
      }
      if (mySeq === activeNewsRefreshSeq) {
        isRefreshingAiNews = false;
        const btnAfter = document.getElementById('btnRefreshAiNews');
        if (btnAfter) {
          btnAfter.classList.remove('is-refreshing');
        }
      }
    }
  };

  function setTextIfChanged(el, val) {
    if (!el) return;
    const str = String(val);
    if (el.textContent !== str) {
      el.textContent = str;
    }
  }

  function renderSidePanelCounts() {
    const countAllEl = document.getElementById('sideCountAll');
    const countNewsEl = document.getElementById('sideCountNews');
    const quickCountAllEl = document.getElementById('quickSwitchCountAll');
    const quickCountNewsEl = document.getElementById('quickSwitchCountNews');
    const countMyEl = document.getElementById('sideCountMyFlows');
    const countStarEl = document.getElementById('sideCountStarred');
    const countRepEl = document.getElementById('sideCountReplies');
    const countMsgEl = document.getElementById('sideCountMessages');
    const sideBtnReports = document.getElementById('sideBtnReports');
    const countReportsEl = document.getElementById('sideCountReports');
    const isDev = Boolean(currentUser && isDeveloperUser(currentUser.usernameLower));

    const repliesCount = currentUser ? getRepliesToMyPosts().length : 0;
    const inboxBadgeCount = currentUser ? Math.max(activityUnreadCount, activityItemsList.length > 0 ? activityUnreadCount : repliesCount) : 0;
    const pendingIn = getIncomingPendingRequestsForMe().length;
    const totalChats = getMyConversationPeers().length;
    const nonNewsFlowsCount = allPosts.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news' && getRigidNewsCategoryKey(p) !== 'hotties').length;
    const generalNewsColumnCount = getCombinedNewsColumnPosts().filter(p => getRigidNewsCategoryKey(p) !== 'hotties').length;
    const isNewsActive = activeViewMode === 'board' && activeFilter === 'news';
    const isBoardAllActive = activeViewMode === 'board' && activeFilter !== 'news';

    setTextIfChanged(countAllEl, nonNewsFlowsCount);
    setTextIfChanged(countNewsEl, generalNewsColumnCount);
    setTextIfChanged(document.getElementById('sideCountChannels'), publicChannelsList.length);
    setTextIfChanged(document.getElementById('sideCountFollowing'), followedChannelsSet.size + followedUsersSet.size);
    setTextIfChanged(quickCountAllEl, nonNewsFlowsCount);
    setTextIfChanged(quickCountNewsEl, generalNewsColumnCount);
    setTextIfChanged(countMyEl, currentUser ? getMyPosts().length : 0);
    setTextIfChanged(countStarEl, getStarredPosts().filter(p => isHottiesAgeVerified() || getRigidNewsCategoryKey(p) !== 'hotties').length);
    setTextIfChanged(countRepEl, inboxBadgeCount);
    setTextIfChanged(countMsgEl, pendingIn > 0 ? `${pendingIn} new` : totalChats);

    if (sideBtnReports) {
      sideBtnReports.style.display = isDev ? 'flex' : 'none';
    }
    if (countReportsEl && isDev) {
      setTextIfChanged(countReportsEl, getReportedPostGroups().length);
    }

    const sideBtnDevSources = document.getElementById('sideBtnDevSources');
    const btnDevSources = document.getElementById('btnDevSources');
    if (sideBtnDevSources) {
      sideBtnDevSources.style.display = isDev ? 'flex' : 'none';
      if (isDev && cachedDeveloperSources) {
        setTextIfChanged(document.getElementById('sideCountDevSources'), cachedDeveloperSources.customSources?.length || 0);
      } else if (isDev && !cachedDeveloperSources) {
        fetchDeveloperSourcesList();
      }
    }
    if (btnDevSources) {
      btnDevSources.classList.toggle('visible', isDev && isNewsActive);
      btnDevSources.style.display = (isDev && isNewsActive) ? 'inline-flex' : 'none';
    }

    document.getElementById('sideBtnBoard')?.classList.toggle('active', isBoardAllActive && activeBoardScope === 'all');
    document.getElementById('sideBtnNews')?.classList.toggle('active', isNewsActive);
    document.getElementById('sideBtnChannels')?.classList.toggle('active', activeViewMode === 'channels' || activeViewMode === 'channel');
    document.getElementById('sideBtnFollowing')?.classList.toggle('active', isBoardAllActive && activeBoardScope === 'following');
    document.getElementById('quickSwitchAll')?.classList.toggle('active', isBoardAllActive || activeViewMode === 'channels' || activeViewMode === 'channel');
    document.getElementById('quickSwitchNews')?.classList.toggle('active', isNewsActive);
    document.getElementById('btnRefreshAiNews')?.classList.toggle('visible', isNewsActive);

    document.getElementById('sideBtnMyFlows')?.classList.toggle('active', activeViewMode === 'my-flows');
    document.getElementById('sideBtnStarred')?.classList.toggle('active', activeViewMode === 'starred');
    document.getElementById('sideBtnReplies')?.classList.toggle('active', activeViewMode === 'replies');
    document.getElementById('sideBtnMessages')?.classList.toggle('active', activeViewMode === 'messages');
    sideBtnReports?.classList.toggle('active', activeViewMode === 'reports');

    const appRepBadge = document.getElementById('appNavCountReplies');
    if (appRepBadge) {
      setTextIfChanged(appRepBadge, inboxBadgeCount);
      appRepBadge.classList.toggle('show', inboxBadgeCount > 0);
    }
    const appMsgBadge = document.getElementById('appNavCountMessages');
    if (appMsgBadge) {
      const msgBadgeCount = pendingIn > 0 ? pendingIn : totalChats;
      setTextIfChanged(appMsgBadge, pendingIn > 0 ? `${pendingIn}` : `${totalChats}`);
      appMsgBadge.classList.toggle('show', msgBadgeCount > 0);
    }

    if (typeof window.syncLiquidGlassNavPill === 'function') {
      window.syncLiquidGlassNavPill(0, false);
    }
    if (typeof window.syncTopSliderPill === 'function') {
      window.syncTopSliderPill(0, false);
    }
  }

  function renderFilters() {
    const tagCounts = {};
    let nonNewsAllCount = 0;
    allPosts.forEach(p => {
      const cat = getEffectivePostCategory(p);
      if (cat !== 'news' && !p.isAiNews && p.docType !== 'ai_news' && getRigidNewsCategoryKey(p) !== 'hotties') {
        nonNewsAllCount++;
        tagCounts[cat] = (tagCounts[cat] || 0) + 1;
      }
    });

    const combinedNewsPosts = getCombinedNewsColumnPosts();
    const generalNewsPosts = combinedNewsPosts.filter(p => getRigidNewsCategoryKey(p) !== 'hotties');
    const totalNewsCount = generalNewsPosts.length;
    tagCounts['news'] = totalNewsCount;

    const sectorCounts = { all_news: totalNewsCount };
    NEWS_SECTOR_DEFINITIONS.forEach(sec => {
      sectorCounts[sec.key] = 0;
    });
    combinedNewsPosts.forEach(post => {
      const matchedSectors = getNewsItemSectors(post);
      matchedSectors.forEach(secKey => {
        if (typeof sectorCounts[secKey] === 'number') {
          sectorCounts[secKey]++;
        }
      });
    });

    const boardCategories = ['all','confession','story','opinion','question','other'];
    const newsSectorItems = [
      { key: 'all_news', label: '📰 All News Categories', shortLabel: 'All News', dotClass: 'dot-sector-all_news' },
      ...NEWS_SECTOR_DEFINITIONS
    ];

    const fg = document.getElementById('filterGroup');
    const labelEl = document.getElementById('filterDropdownLabel');
    if (labelEl) {
      let nextLabelHTML;
      if (activeFilter === 'news') {
        const secMeta = getNewsSectorMeta(activeNewsSector);
        const displayLabel = activeNewsSector === 'all_news' ? 'All News' : secMeta.shortLabel;
        nextLabelHTML = `<span class="filter-color-dot ${esc(secMeta.dotClass)}"></span><span>${esc(displayLabel)}</span>`;
      } else {
        nextLabelHTML = `<span class="filter-color-dot dot-${esc(activeFilter)}"></span><span>${TAG_LABELS[activeFilter] || 'All Flows'}</span>`;
      }
      if (labelEl.innerHTML !== nextLabelHTML) {
        labelEl.innerHTML = nextLabelHTML;
      }
    }
    if (!fg) return;

    // STRICT DISTINCTION:
    // - When in News (activeFilter === 'news'), ONLY show News Categories in #filterGroup.
    // - When in All Flows / The Board (activeFilter !== 'news'), ONLY show Board Flow Categories in #filterGroup.
    const isDev = Boolean(currentUser && isDeveloperUser(currentUser.usernameLower));
    const isNewsMode = activeFilter === 'news';
    const filterSig = isNewsMode
      ? `news_only|${isDev ? 'dev' : 'nodev'}|${activeNewsSector}|` + newsSectorItems.map(sec => `${sec.key}:${sectorCounts[sec.key] || 0}`).join(',')
      : `board_only|${activeFilter}|` + boardCategories.map(cat => `${cat}:${cat === 'all' ? nonNewsAllCount : (tagCounts[cat] || 0)}`).join(',');

    if (fg.dataset.filterSig === filterSig && fg.children.length > 0) {
      return;
    }
    fg.dataset.filterSig = filterSig;
    fg.innerHTML = '';

    if (isNewsMode) {
      const header = document.createElement('div');
      header.className = 'filter-section-header';
      header.innerHTML = `<span>📰 News Categories</span><span>${totalNewsCount}</span>`;
      fg.appendChild(header);

      if (isDev) {
        const devBtn = document.createElement('button');
        devBtn.type = 'button';
        devBtn.className = 'filter-btn filter-dev-btn';
        devBtn.style.cssText = 'background: rgba(245, 158, 11, 0.12); border: 1px dashed rgba(245, 158, 11, 0.45); margin-bottom: 0.35rem;';
        devBtn.innerHTML = `
          <span class="filter-btn-left">
            <span>📡</span>
            <span style="font-weight: 700; color: #b45309;">+ Manage / Add Sources (@marvelist)</span>
          </span>
          <span class="filter-count">⚡</span>
        `;
        devBtn.onclick = (e) => {
          e.stopPropagation();
          fg.classList.remove('open');
          openDeveloperSourcesModal();
        };
        fg.appendChild(devBtn);
      }

      newsSectorItems.forEach(sec => {
        const count = sectorCounts[sec.key] || 0;
        const isActive = activeNewsSector === sec.key;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'filter-btn' + (sec.isSubcategory ? ' filter-sub-btn' : '') + (isActive ? ' active' : '');
        btn.innerHTML = `
          <span class="filter-btn-left">
            <span class="filter-color-dot ${esc(sec.dotClass)}"></span>
            <span>${esc(sec.label)}</span>
          </span>
          <span class="filter-count">${count}</span>
        `;
        btn.onclick = () => {
          if (sec.key === 'hotties' && !isHottiesAgeVerified()) {
            fg.classList.remove('open');
            openHottiesAgeVerificationModal();
            return;
          }
          activeFilter = 'news';
          activeNewsSector = sec.key;
          shouldAnimateFeedCards = false;
          fg.classList.remove('open');
          if (!aiTechNewsItems || aiTechNewsItems.length === 0) {
            fetchAndSyncAiTechNews(false);
          }
          renderAll();
        };
        fg.appendChild(btn);
      });
    } else {
      const header = document.createElement('div');
      header.className = 'filter-section-header';
      header.innerHTML = `<span>📋 Flow Categories</span><span>${nonNewsAllCount}</span>`;
      fg.appendChild(header);

      boardCategories.forEach(cat => {
        const count = cat === 'all' ? nonNewsAllCount : (tagCounts[cat] || 0);
        const isActive = activeFilter === cat;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'filter-btn' + (isActive ? ' active' : '');
        btn.innerHTML = `
          <span class="filter-btn-left">
            <span class="filter-color-dot dot-${cat}"></span>
            <span>${TAG_LABELS[cat]}</span>
          </span>
          <span class="filter-count">${count}</span>
        `;
        btn.onclick = () => {
          const prevSlot = getScreenSlotIndex(activeViewMode, activeFilter);
          const nextSlot = getScreenSlotIndex(activeViewMode, cat);
          activeFilter = cat;
          shouldAnimateFeedCards = false;
          fg.classList.remove('open');
          renderAll();
          triggerScreenSwipeAnimation(nextSlot >= prevSlot ? 'right' : 'left', false);
        };
        fg.appendChild(btn);
      });
    }
  }

  function matchesSearchQuery(post, qLower) {
    if (!qLower) return true;
    const bodyText = post.hasEmptyBody ? '' : (post.body || '');
    if (_pfWasm) {
      const w = pfWasmCall('search_match', JSON.stringify({
        q: qLower,
        title: post.title || '',
        body: bodyText,
        alias: post.alias || '',
        uname: post.authorUsername || '',
        channel: post.channelSlug || ''
      }));
      if (w !== null) return w === '1';
    }
    const cleanUserQ = qLower.startsWith('@') ? qLower.slice(1) : qLower;
    const title = String(post.title || '').toLowerCase();
    const body = String(bodyText).toLowerCase();
    const alias = String(post.alias || '').toLowerCase();
    const uname = String(post.authorUsername || '').toLowerCase();
    if (qLower.startsWith('#') && qLower.length > 1) {
      const re = new RegExp(`(^|[^a-z0-9_])${qLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_])`, 'i');
      return re.test(title) || re.test(body);
    }
    return (
      title.includes(qLower) ||
      body.includes(qLower) ||
      alias.includes(cleanUserQ) ||
      uname.includes(cleanUserQ)
    );
  }

  function buildAiPersonalizationBannerElement() {
    const bar = document.createElement('div');
    const freshness = getNewsFreshnessMeta();
    const topEntities = getTopPreferredEntitiesForQuery(3);
    const prefHint = (newsSortMode === 'personalized' && topEntities.length > 0 && activeNewsSector !== 'hotties')
      ? `<span class="news-sort-options-label" style="font-size:12px; opacity:0.86;">✨ Tailored for: ${esc(topEntities.join(', '))}</span>`
      : `<span class="news-sort-options-label">📰 Sort Feed</span>`;
    const customizePanelHTML = newsCustomizeOpen ? `
      <div class="news-customize-panel">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem;">
          <strong style="font-size:0.78rem;">Visible News Categories</strong>
          <span style="font-size:0.7rem; color:var(--ink-muted);">Applies to All News feed</span>
        </div>
        <div class="news-customize-chips">
          ${CUSTOMIZABLE_NEWS_CATEGORIES.map(c => {
            const enabled = !hiddenNewsCategoriesSet.has(c.key);
            return `<button type="button" class="news-cat-toggle-chip ${enabled ? 'enabled' : ''}" onclick="toggleHiddenNewsCategory('${c.key}')">${enabled ? '✓ ' : '+ '}${esc(c.label)}</button>`;
          }).join('')}
        </div>
      </div>
    ` : '';
    bar.innerHTML = `
      <div class="news-sort-options-bar">
        <div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">
          ${prefHint}
          <span class="news-freshness-pill ${freshness.isFresh ? 'is-fresh' : 'is-cached'}">${esc(freshness.label)}</span>
        </div>
        <div class="news-sort-options-group" role="tablist" aria-label="News Feed Sort Options">
          <button type="button" class="btn-ai-sort-mode ${newsSortMode === 'personalized' ? 'active' : ''}" onclick="setNewsSortMode('personalized')">✨ For You</button>
          <button type="button" class="btn-ai-sort-mode ${newsSortMode === 'date' ? 'active' : ''}" onclick="setNewsSortMode('date')">🕒 Latest</button>
          <button type="button" class="btn-ai-sort-mode ${newsCustomizeOpen ? 'active' : ''}" onclick="toggleNewsCustomizePanel()">⚙ Categories</button>
        </div>
      </div>
      <div class="pf-inline-search-wrap">
        <input
          type="text"
          id="inlineNewsSearchInput"
          class="pf-inline-search-input"
          placeholder="Search headlines, sources, or topics…"
          value="${esc(inlineNewsSearch)}"
          oninput="handleInlineNewsSearch(this.value)"
        />
        ${inlineNewsSearch ? `<button type="button" class="pf-inline-search-clear" onclick="handleInlineNewsSearch('')" aria-label="Clear news search">✕</button>` : ''}
      </div>
      ${customizePanelHTML}
    `;
    return bar;
  }

  function renderFeed() {
    const feed = document.getElementById('feed');
    const pmShell = document.getElementById('paperMessagesShell');
    const mainContainer = document.querySelector('.container');
    const sectionTitle = document.getElementById('feedSectionTitle');
    const feedCount = document.getElementById('feedCount');
    const viewBanner = document.getElementById('viewModeBanner');
    const viewBannerText = document.getElementById('viewModeBannerText');
    const filterWrap = document.getElementById('filterDropdownWrap');
    const searchBubble = document.getElementById('floatingSearchBubble');
    const qLower = searchQuery.toLowerCase();

    const quickSwitcher = document.getElementById('quickColumnSwitcher');
    document.getElementById('btnRefreshAiNews')?.classList.toggle('visible', activeViewMode === 'board' && activeFilter === 'news');

    // MODE 5: PAPER MESSAGES (ENCRYPTED WHATSAPP-STYLE IN-APP MESSENGER — CONSTANT FULL PAGE)
    if (activeViewMode === 'messages') {
      document.body.classList.add('pm-fullscreen-open');
      mainContainer?.classList.add('messages-mode-container');
      if (feed) feed.style.display = 'none';
      if (pmShell) pmShell.classList.add('active');
      if (filterWrap) filterWrap.style.display = 'none';
      if (searchBubble) searchBubble.style.display = 'none';
      if (quickSwitcher) quickSwitcher.style.display = 'none';
      renderPaperMessagesUI();
      return;
    }

    document.body.classList.remove('pm-fullscreen-open');
    mainContainer?.classList.remove('messages-mode-container');
    if (feed) feed.style.display = 'block';
    if (pmShell) pmShell.classList.remove('active');
    if (searchBubble) searchBubble.style.display = 'inline-flex';
    if (quickSwitcher) {
      quickSwitcher.style.display = (activeViewMode === 'board') ? 'flex' : 'none';
    }
    const nextViewKey = `${activeViewMode}|${activeFilter}|${activeNewsSector}`;
    if (feed && _lastRenderedViewKey !== nextViewKey) {
      _lastRenderedViewKey = nextViewKey;
      feed.classList.remove('pf-view-enter');
      void feed.offsetWidth;
      feed.classList.add('pf-view-enter');
    }

    // MODE 6: DEVELOPER REPORTS MODERATION SECTION (MARVELIST ONLY)
    if (activeViewMode === 'reports') {
      if (sectionTitle) sectionTitle.textContent = 'Reported Flows';
      if (filterWrap) filterWrap.style.display = 'none';
      if (viewBanner) {
        viewBanner.classList.add('show');
        viewBannerText.innerHTML = `🚩 <strong>Developer Moderation (@Marvelist)</strong> — Flows with &gt;3 reports are removed automatically`;
      }

      const groups = getReportedPostGroups();
      feedCount.textContent = `${groups.length} reported flow${groups.length !== 1 ? 's' : ''}`;

      if (groups.length === 0) {
        feed.innerHTML = `<div class="empty-state"><span class="empty-icon">🚩</span><p>No reported flows right now. Everything looks clean!</p></div>`;
        return;
      }

      feed.innerHTML = '';
      groups.forEach(({ postId, reports, livePost }) => {
        const firstRep = reports[0];
        const titleText = livePost?.title || firstRep?.flowTitleSnapshot || '';
        const bodyText = livePost
          ? (livePost.hasEmptyBody ? '[Media Attachment Flow]' : (livePost.body || ''))
          : (firstRep?.flowBodySnapshot || '[Removed Flow]');
        const authorText = livePost
          ? (livePost.authorUsername ? `@${livePost.alias || livePost.authorUsername}` : (livePost.alias || 'Anonymous'))
          : (firstRep?.flowAuthorSnapshot || 'Unknown');
        const isAutoRemoved = !livePost || reports.length > 3;

        const card = document.createElement('div');
        card.className = 'report-moderation-card';
        const reasonsHTML = reports.map(r => {
          const rTime = r.createdAt ? formatTime(new Date(r.createdAt)) : '';
          return `<div>• <strong>@${esc(r.reporterUsername)}</strong>: ${esc(r.reason)} <span style="opacity:0.65;">(${rTime})</span></div>`;
        }).join('');

        card.innerHTML = `
          <div class="report-mod-top">
            <div style="font-family: var(--mono); font-size: 0.74rem;">
              <strong>Flow by ${esc(authorText)}</strong>
              ${isAutoRemoved ? `<span style="color:#dc2626;margin-left:0.4rem;">(Auto-Removed &gt;3 Reports)</span>` : ''}
            </div>
            <span class="report-count-pill">🚩 ${reports.length} Report${reports.length !== 1 ? 's' : ''} ${reports.length <= 3 ? `(${4 - reports.length} more until auto-removal)` : ''}</span>
          </div>
          ${titleText ? `<div class="card-title" style="font-size:1rem;margin-bottom:0.35rem;">${esc(titleText)}</div>` : ''}
          <div class="card-body" style="font-size:0.88rem;margin-bottom:0.5rem;">${esc(bodyText)}</div>
          <div class="report-reasons-list">
            <div style="font-weight:600;color:var(--ink);">Submitted Reports:</div>
            ${reasonsHTML}
          </div>
          <div style="display:flex;gap:0.55rem;justify-content:flex-end;flex-wrap:wrap;margin-top:0.75rem;">
            ${livePost ? `<button type="button" class="btn-small" onclick="jumpToFlowFromReply('${esc(postId)}')">View on Board →</button>` : ''}
            <button type="button" class="btn-small" onclick="dismissReportsForPost('${esc(postId)}')">✓ Dismiss Reports</button>
            <button type="button" class="btn-small btn-delete-own" onclick="deleteReportedFlowAsDev('${esc(postId)}')">🗑 Remove Flow &amp; Reports</button>
          </div>
        `;
        feed.appendChild(card);
      });
      return;
    }

    // MODE 3: UNIFIED ACTIVITY INBOX (REPLIES, @MENTIONS, FOLLOWS & UPVOTES)
    if (activeViewMode === 'replies') {
      if (sectionTitle) sectionTitle.textContent = 'Activity';
      if (filterWrap) filterWrap.style.display = 'none';
      if (viewBanner) {
        viewBanner.classList.add('show');
        viewBannerText.innerHTML = `🔔 Replies, @mentions, follows &amp; votes for <strong>@${esc(currentUser?.username || '')}</strong>`;
      }

      const combined = [];
      const seenKeys = new Set();

      // Merge server-tracked social activity records
      (activityItemsList || []).forEach(act => {
        if (!act) return;
        const key = act.id || `${act.type}|${act.actorUsername}|${act.postId}|${act.createdAt}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        combined.push({
          id: key,
          type: act.type || 'mention',
          actor: act.actor || act.actorUsername || 'Someone',
          actorUsername: act.actorUsername || '',
          postId: act.postId || '',
          channelSlug: act.channelSlug || '',
          text: act.text || '',
          createdAt: Number(act.createdAt) || 0,
          read: Boolean(act.read)
        });
      });

      // Merge live Firestore replies to my flows
      getRepliesToMyPosts().forEach(({ comment, post }) => {
        const cid = comment?.docId || comment?.id || `${post?.id}_${comment?.createdAt}`;
        const dup = combined.some(x => x.type === 'reply' && x.postId === post?.id && x.actorUsername === (comment?.authorUsername || '').toLowerCase() && Math.abs((x.createdAt || 0) - (comment?.createdAt || 0)) < 15000);
        if (dup) return;
        combined.push({
          id: `reply_${cid}`,
          type: 'reply',
          actor: comment.author || 'Anonymous',
          actorUsername: comment.authorUsername || '',
          postId: post?.id || '',
          channelSlug: resolvePostChannelSlug(post) || '',
          text: comment.text || '',
          createdAt: Number(comment.createdAt) || 0,
          read: (typeof seenReplyIdsSet !== 'undefined' && seenReplyIdsSet.has(cid))
        });
      });

      combined.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      let filtered = combined.filter(item => {
        if (activeActivityTab === 'replies') return item.type === 'reply';
        if (activeActivityTab === 'mentions') return item.type === 'mention';
        if (activeActivityTab === 'follows') return item.type === 'follow_user' || item.type === 'follow_channel' || item.type === 'upvote';
        return true;
      });

      if (qLower) {
        const qUser = qLower.replace(/^@/, '');
        filtered = filtered.filter(item =>
          String(item.text || '').toLowerCase().includes(qLower) ||
          String(item.actor || '').toLowerCase().includes(qUser) ||
          String(item.channelSlug || '').toLowerCase().includes(qUser)
        );
      }

      const unreadTotal = combined.filter(i => !i.read).length;
      feedCount.textContent = unreadTotal > 0
        ? `${filtered.length} item${filtered.length !== 1 ? 's' : ''} · ${unreadTotal} unread`
        : `${filtered.length} item${filtered.length !== 1 ? 's' : ''}`;

      const frag = document.createDocumentFragment();
      const tabsBar = document.createElement('div');
      tabsBar.className = 'activity-tabs-bar';
      tabsBar.innerHTML = `
        <div class="social-seg-group" role="tablist" aria-label="Activity Filters">
          <button type="button" class="social-seg-btn ${activeActivityTab === 'all' ? 'active' : ''}" onclick="setActivityTab('all')">All</button>
          <button type="button" class="social-seg-btn ${activeActivityTab === 'replies' ? 'active' : ''}" onclick="setActivityTab('replies')">Replies</button>
          <button type="button" class="social-seg-btn ${activeActivityTab === 'mentions' ? 'active' : ''}" onclick="setActivityTab('mentions')">Mentions</button>
          <button type="button" class="social-seg-btn ${activeActivityTab === 'follows' ? 'active' : ''}" onclick="setActivityTab('follows')">Follows</button>
        </div>
        ${combined.length > 0 ? `<button type="button" class="btn-small" onclick="markAllActivityRead()">Mark all read</button>` : ''}
      `;
      frag.appendChild(tabsBar);

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.innerHTML = `<span class="empty-icon">🔔</span><p>No ${activeActivityTab === 'all' ? 'activity' : esc(activeActivityTab)} yet.</p>`;
        frag.appendChild(empty);
        feed.replaceChildren(frag);
        return;
      }

      const listWrap = document.createElement('div');
      filtered.forEach(item => {
        const card = document.createElement('div');
        card.className = `activity-card ${item.read ? '' : 'unread'}`;
        let icon = '🔔';
        let verb = 'interacted with you';
        if (item.type === 'reply') { icon = '💬'; verb = item.channelSlug ? `replied in c/${esc(item.channelSlug)}` : 'replied to your flow'; }
        else if (item.type === 'mention') { icon = '@'; verb = item.channelSlug ? `mentioned you in c/${esc(item.channelSlug)}` : 'mentioned you'; }
        else if (item.type === 'follow_user') { icon = '👤'; verb = 'started following you'; }
        else if (item.type === 'follow_channel') { icon = '✦'; verb = `followed your channel c/${esc(item.channelSlug)}`; }
        else if (item.type === 'upvote') { icon = '▲'; verb = 'upvoted your flow'; }

        card.onclick = () => {
          if (item.postId) jumpToFlowFromReply(item.postId);
          else if (item.type === 'follow_channel' && item.channelSlug) openPublicChannel(item.channelSlug, 'posts');
          else if (item.actorUsername) openUserProfileModal(item.actor, item.actorUsername, null);
        };

        const timeLabel = item.createdAt ? formatTime(new Date(item.createdAt)) : '';
        card.innerHTML = `
          <div class="activity-icon-wrap" aria-hidden="true">${icon}</div>
          <div class="activity-body">
            <div class="activity-head"><strong>@${esc(item.actor)}</strong> ${verb}</div>
            ${item.text ? `<div class="activity-snippet">${formatRichTextWithMentions(item.text)}</div>` : ''}
            ${timeLabel ? `<div class="activity-time">${esc(timeLabel)}</div>` : ''}
          </div>
          ${!item.read ? `<span class="activity-unread-dot" aria-label="Unread"></span>` : ''}
        `;
        listWrap.appendChild(card);
      });
      frag.appendChild(listWrap);
      feed.replaceChildren(frag);
      scheduleFramerCardStagger(listWrap, {
        selector: '.activity-card',
        viewKey: `activity|${activeActivityTab}|${qLower}`,
        staggerStep: 0.036,
        startDelay: 0.01,
        yOffset: 12,
        fromScale: 0.985
      });
      return;
    }

    // MODE 7: PUBLIC CHANNELS DIRECTORY (INSTAGRAM × REDDIT DISCOVERY)
    if (activeViewMode === 'channels') {
      if (sectionTitle) sectionTitle.textContent = 'Public Channels';
      if (filterWrap) filterWrap.style.display = 'none';
      if (viewBanner) viewBanner.classList.remove('show');
      if (quickSwitcher) quickSwitcher.style.display = 'flex';
      feed.dataset.feedSignature = '';

      const chQuery = (channelDirectorySearch || qLower || '').trim().toLowerCase();
      const matchingChannels = getFilteredSortedChannels(chQuery);
      feedCount.textContent = `${matchingChannels.length} public channel${matchingChannels.length !== 1 ? 's' : ''}`;

      const categories = [
        { key: 'all', label: 'All' },
        { key: 'gaming', label: '🎮 Gaming' },
        { key: 'cinema', label: '🎬 Cinema' },
        { key: 'ai', label: '🤖 AI & Tech' },
        { key: 'science', label: '🔬 Science' },
        { key: 'community', label: '💬 Community' }
      ];

      const wrap = document.createElement('div');
      wrap.innerHTML = `
        <div class="social-feed-toolbar">
          <div class="social-seg-group" role="tablist" aria-label="Feed Scope">
            <button type="button" class="social-seg-btn" onclick="setBoardScope('all')">All Flows</button>
            <button type="button" class="social-seg-btn" onclick="setBoardScope('following')">Following${(followedChannelsSet.size + followedUsersSet.size) > 0 ? ` (${followedChannelsSet.size + followedUsersSet.size})` : ''}</button>
            <button type="button" class="social-seg-btn active" onclick="setBoardScope('channels')">Channels</button>
          </div>
          <button type="button" class="btn-create-channel-primary" onclick="openCreateChannelModal()">+ Create Channel</button>
        </div>
        <div class="channels-dir-toolbar" style="display:flex; flex-direction:column; gap:0.55rem;">
          <div class="channels-dir-search-wrap">
            <input
              type="text"
              id="channelDirSearchInput"
              class="channels-dir-search"
              placeholder="Search public channels (e.g. gaming, cinema, ai-builders)…"
              value="${esc(channelDirectorySearch)}"
              oninput="handleChannelDirSearch(this.value)"
            />
            <button type="button" id="channelDirClearBtn" class="channels-dir-clear-btn" style="display:${channelDirectorySearch ? 'inline-flex' : 'none'};" onclick="clearChannelDirSearch()" aria-label="Clear search">✕</button>
          </div>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem; flex-wrap:wrap;">
            <div class="social-seg-group" role="tablist" aria-label="Sort Channels">
              <button type="button" class="social-seg-btn ${channelDirectorySort === 'trending' ? 'active' : ''}" onclick="setChannelDirSort('trending')">▲ Trending</button>
              <button type="button" class="social-seg-btn ${channelDirectorySort === 'popular' ? 'active' : ''}" onclick="setChannelDirSort('popular')">Popular</button>
              <button type="button" class="social-seg-btn ${channelDirectorySort === 'new' ? 'active' : ''}" onclick="setChannelDirSort('new')">New</button>
            </div>
          </div>
          <div class="channels-cat-row" role="tablist" aria-label="Channel Categories">
            ${categories.map(c => `<button type="button" class="channels-cat-chip ${channelDirectoryCategory === c.key ? 'active' : ''}" onclick="setChannelDirCategory('${c.key}')">${c.label}</button>`).join('')}
          </div>
        </div>
      `;

      const lbHTML = buildTrendingLeaderboardHTML();
      if (lbHTML) {
        const lbWrap = document.createElement('div');
        lbWrap.innerHTML = lbHTML;
        wrap.appendChild(lbWrap);
      }

      const grid = document.createElement('div');
      grid.id = 'channelDirectoryGrid';
      grid.className = 'channel-directory-grid';
      grid.innerHTML = buildChannelDirectoryCardsHTML(matchingChannels);

      wrap.appendChild(grid);
      feed.replaceChildren(wrap);
      scheduleFramerCardStagger(grid, {
        selector: '.channel-dir-card',
        viewKey: `channels|${channelDirectorySort}|${channelDirectoryCategory}|${chQuery}`,
        staggerStep: 0.048,
        startDelay: 0.015,
        yOffset: 18,
        fromScale: 0.976
      });
      return;
    }

    // MODE 8: DEDICATED PUBLIC CHANNEL PAGE (c/slug — INSTAGRAM × REDDIT COMMUNITY)
    if (activeViewMode === 'channel') {
      const ch = getChannelBySlug(activeChannelSlug) || publicChannelsList[0];
      if (!ch) {
        window.openChannelsDirectory();
        return;
      }
      if (sectionTitle) sectionTitle.textContent = `c/${ch.slug}`;
      if (filterWrap) filterWrap.style.display = 'none';
      if (viewBanner) viewBanner.classList.remove('show');
      if (quickSwitcher) quickSwitcher.style.display = 'none';
      feed.dataset.feedSignature = '';

      const isFollowing = followedChannelsSet.has(ch.slug);
      let channelPosts = getPostsForPublicChannel(ch.slug);
      if (qLower) {
        channelPosts = channelPosts.filter(p => matchesSearchQuery(p, qLower));
      }
      const chMeta = channelMetaBySlug[ch.slug] || { mods: [], banned: [], pinnedPostIds: [] };
      const chPinsSet = new Set(Array.isArray(chMeta.pinnedPostIds) ? chMeta.pinnedPostIds : []);
      channelPosts.sort((a, b) => {
        const ap = chPinsSet.has(a.id) ? 1 : 0;
        const bp = chPinsSet.has(b.id) ? 1 : 0;
        if (bp !== ap) return bp - ap;
        if (activeBoardSort === 'top') return getPostVoteState(b).score - getPostVoteState(a).score;
        if (activeBoardSort === 'hot') return computeRedditHotScore(b) - computeRedditHotScore(a);
        return getPostTimestampMs(b) - getPostTimestampMs(a);
      });

      const mediaPosts = channelPosts.filter(p => Boolean(p.imageUrl || p.videoUrl || (Array.isArray(postGalleriesMap[p.id]) && postGalleriesMap[p.id].length > 0)));
      feedCount.textContent = `${channelPosts.length} post${channelPosts.length !== 1 ? 's' : ''} · ${Number(ch.memberCount || 0).toLocaleString()} followers`;

      const frag = document.createDocumentFragment();
      const hero = document.createElement('div');
      hero.className = 'channel-hero-card';
      const coverStyle = ch.coverImage
        ? `background-image:url('${esc(ch.coverImage)}');`
        : `background:${ch.coverGradient || ch.accent || '#c84b2f'};`;
      hero.innerHTML = `
        <div class="channel-hero-cover" style="${coverStyle}">
          <button type="button" class="channel-hero-back" onclick="setBoardScope('all')">← All Flows</button>
        </div>
        <div class="channel-hero-inner">
          <div class="channel-hero-top">
            <div class="channel-hero-emblem" style="background:${esc(ch.accent || '#c84b2f')};">${esc(ch.icon || '✦')}</div>
            <div class="channel-hero-actions">
              <button type="button" class="btn-follow-toggle ${isFollowing ? 'following' : ''}" onclick="toggleFollowChannel('${esc(ch.slug)}', event)">
                ${isFollowing ? 'Following' : 'Follow'}
              </button>
              <button type="button" class="btn-create-channel-primary" onclick="openComposeModal('${esc(ch.slug)}')">+ Post in c/${esc(ch.slug)}</button>
              <button type="button" class="btn-small" onclick="sharePublicChannel('${esc(ch.slug)}')" title="Copy channel link">Share ↗</button>
            </div>
          </div>
          <h3 class="channel-hero-title">${esc(ch.name)}${ch.verified ? ' ✓' : ''}</h3>
          <div class="channel-hero-meta">
            <span>c/${esc(ch.slug)}</span>
            <span aria-hidden="true">·</span>
            <span>${Number(ch.memberCount || 0).toLocaleString()} followers</span>
            <span aria-hidden="true">·</span>
            <span>${channelPosts.length} posts</span>
            <span aria-hidden="true">·</span>
            <span>Created by @${esc(ch.creatorUsername || 'marvelist')}</span>
          </div>
          ${ch.description ? `<p class="channel-hero-desc">${esc(ch.description)}</p>` : ''}
        </div>
        <div class="channel-tabs-bar" role="tablist" aria-label="Channel Views">
          <button type="button" class="channel-tab-btn ${activeChannelTab === 'posts' ? 'active' : ''}" onclick="setChannelTab('posts')">Posts (${channelPosts.length})</button>
          <button type="button" class="channel-tab-btn ${activeChannelTab === 'media' ? 'active' : ''}" onclick="setChannelTab('media')">Media (${mediaPosts.length})</button>
          <button type="button" class="channel-tab-btn ${activeChannelTab === 'about' ? 'active' : ''}" onclick="setChannelTab('about')">About &amp; Rules</button>
        </div>
      `;
      frag.appendChild(hero);

      if (activeChannelTab === 'media') {
        if (mediaPosts.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.innerHTML = `<span class="empty-icon">📷</span><p>No visual posts in c/${esc(ch.slug)} yet. Share the first photo!</p>`;
          frag.appendChild(empty);
        } else {
          const grid = document.createElement('div');
          grid.className = 'channel-media-grid';
          mediaPosts.forEach((mp, mIdx) => {
            const tile = document.createElement('div');
            tile.className = 'channel-media-tile';
            tile.setAttribute('data-media-id', mp.id || `media_${mIdx}`);
            if (mp.videoUrl && !mp.imageUrl) {
              tile.onclick = () => window.openPublicChannel(ch.slug, 'posts');
              tile.innerHTML = `
                <video src="${esc(mp.videoUrl)}" muted playsinline preload="metadata" style="width:100%;height:100%;object-fit:cover;display:block;background:#000;"></video>
                <div class="channel-media-caption">🎬 ${esc(mp.title || (mp.body || '').slice(0, 60) || 'Short video')}</div>
              `;
            } else {
              tile.onclick = () => openLightbox(mp.imageUrl);
              tile.innerHTML = `
                <img src="${esc(mp.imageUrl)}" alt="${esc(mp.title || 'Channel photo')}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
                <div class="channel-media-caption">${esc(mp.title || (mp.body || '').slice(0, 64))}</div>
              `;
            }
            grid.appendChild(tile);
          });
          frag.appendChild(grid);
        }
      } else if (activeChannelTab === 'about') {
        const creatorLower = String(ch.creatorUsername || 'marvelist').toLowerCase();
        const isFollowingCreator = followedUsersSet.has(creatorLower);
        const isOwnCreator = Boolean(currentUser && currentUser.usernameLower === creatorLower);
        const viewerCanAdmin = isChannelAdmin(ch);
        const viewerCanMod = isChannelMod(ch);
        const modsList = Array.isArray(chMeta.mods) ? chMeta.mods : [];
        const bannedList = Array.isArray(chMeta.banned) ? chMeta.banned : [];
        const rulesArr = (Array.isArray(ch.rules) && ch.rules.length > 0)
          ? ch.rules
          : ['Keep conversations respectful and constructive.', 'Stay on topic for this channel.'];
        const modToolsHTML = viewerCanMod ? `
          <div class="channel-mod-panel">
            <h4 class="channel-about-section-title">🛡 Channel Moderation</h4>
            ${viewerCanAdmin ? `
              <div>
                <div style="font-size:0.74rem; color:var(--ink-muted); margin-bottom:0.35rem;">Moderators (can pin posts &amp; ban users)</div>
                <div class="channel-mod-input-row">
                  <input type="text" id="chModInput-${esc(ch.slug)}" placeholder="@username to add as mod" />
                  <button type="button" class="btn-small" onclick="addChannelModFromInput('${esc(ch.slug)}')">+ Add Mod</button>
                </div>
                <div class="channel-mod-list" style="margin-top:0.45rem;">
                  ${modsList.length ? modsList.map(m => `<span class="channel-mod-pill">🛡 @${esc(m)} <button type="button" onclick="removeChannelMod('${esc(ch.slug)}', '${esc(m)}')" aria-label="Remove mod">✕</button></span>`).join('') : `<span style="font-size:0.74rem;color:var(--ink-muted);">No extra moderators yet.</span>`}
                </div>
              </div>
            ` : ''}
            <div style="margin-top:0.35rem;">
              <div style="font-size:0.74rem; color:var(--ink-muted); margin-bottom:0.35rem;">Banned Users (blocked from posting in c/${esc(ch.slug)})</div>
              <div class="channel-mod-input-row">
                <input type="text" id="chBanInput-${esc(ch.slug)}" placeholder="@username to ban" />
                <button type="button" class="btn-small btn-delete-own" onclick="banUserFromChannelInput('${esc(ch.slug)}')">Ban User</button>
              </div>
              <div class="channel-mod-list" style="margin-top:0.45rem;">
                ${bannedList.length ? bannedList.map(b => `<span class="channel-mod-pill is-ban">⊘ @${esc(b)} <button type="button" onclick="unbanUserFromChannel('${esc(ch.slug)}', '${esc(b)}')" aria-label="Unban user">✕</button></span>`).join('') : `<span style="font-size:0.74rem;color:var(--ink-muted);">No banned users.</span>`}
              </div>
            </div>
          </div>
        ` : '';
        const about = document.createElement('div');
        about.className = 'channel-about-panel';
        about.innerHTML = `
          <div>
            <h4 class="channel-about-section-title">About c/${esc(ch.slug)}</h4>
            <p style="margin:0; font-size:0.88rem; line-height:1.6; color:var(--ink);">${esc(ch.description || ch.tagline || 'Public Paper Flow channel.')}</p>
          </div>
          <div>
            <h4 class="channel-about-section-title">Community Guidelines</h4>
            <ol class="channel-rules-list">
              ${rulesArr.map((rule, idx) => `
                <li>
                  <span class="channel-rule-num">${String(idx + 1).padStart(2, '0')}.</span>
                  <span>${esc(rule)}</span>
                </li>
              `).join('')}
            </ol>
          </div>
          <div class="channel-creator-row">
            <div style="cursor:pointer;" onclick="openUserProfileModal('${esc(creatorLower)}', '${esc(creatorLower)}', event)">
              <div style="font-size:0.74rem; color:var(--ink-muted);">Channel Creator</div>
              <div style="font-size:0.88rem; font-weight:700; color:var(--ink);">@${esc(creatorLower)} ${renderUserBadgesHTML(creatorLower, true)}</div>
            </div>
            ${!isOwnCreator ? `
              <button type="button" class="btn-follow-toggle ${isFollowingCreator ? 'following' : ''}" onclick="toggleFollowUser('${esc(creatorLower)}', event)">
                ${isFollowingCreator ? 'Following' : 'Follow'}
              </button>
            ` : ''}
          </div>
          ${modToolsHTML}
        `;
        frag.appendChild(about);
      } else {
        // Reddit Sort Bar inside Channel
        const sortBar = document.createElement('div');
        sortBar.className = 'social-feed-toolbar';
        sortBar.innerHTML = `
          <span style="font-size:0.8rem; color:var(--ink-muted); font-weight:600;">Sort c/${esc(ch.slug)}</span>
          <div class="social-seg-group" role="tablist" aria-label="Sort Channel Posts">
            <button type="button" class="social-seg-btn ${activeBoardSort === 'hot' ? 'active' : ''}" onclick="setBoardSort('hot')">Hot</button>
            <button type="button" class="social-seg-btn ${activeBoardSort === 'new' ? 'active' : ''}" onclick="setBoardSort('new')">New</button>
            <button type="button" class="social-seg-btn ${activeBoardSort === 'top' ? 'active' : ''}" onclick="setBoardSort('top')">Top</button>
          </div>
        `;
        frag.appendChild(sortBar);

        if (channelPosts.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.innerHTML = `
            <span class="empty-icon">${esc(ch.icon || '✦')}</span>
            <p>No posts in c/${esc(ch.slug)} yet. Be the first to start a thread!</p>
            <button type="button" class="btn-create-channel-primary" style="margin-top:0.65rem;" onclick="openComposeModal('${esc(ch.slug)}')">+ Post in c/${esc(ch.slug)}</button>
          `;
          frag.appendChild(empty);
        } else {
          channelPosts.forEach((p, idx) => frag.appendChild(makeCard(p, idx, false)));
        }
      }

      feed.replaceChildren(frag);
      if (activeChannelTab === 'media') {
        scheduleFramerCardStagger(feed, {
          selector: '.channel-media-tile',
          viewKey: `channel|${ch.slug}|media|${qLower}`,
          staggerStep: 0.04,
          startDelay: 0.015,
          yOffset: 16,
          fromScale: 0.962
        });
      } else if (activeChannelTab === 'posts') {
        scheduleFramerCardStagger(feed, {
          selector: '.card',
          viewKey: `channel|${ch.slug}|posts|${activeBoardSort}|${qLower}`,
          staggerStep: 0.055,
          startDelay: 0.015,
          yOffset: 22,
          fromScale: 0.976
        });
      }
      return;
    }

    // MODE 1, 2 & 4: BOARD, NEWS COLUMN, MY FLOWS, OR STARRED FLOWS
    if (filterWrap) filterWrap.style.display = 'block';

    let baseList = allPosts;
    if (activeViewMode === 'my-flows') {
      if (sectionTitle) sectionTitle.textContent = 'My Flows';
      if (viewBanner) {
        viewBanner.classList.add('show');
        viewBannerText.innerHTML = `✍ Showing flows published by <strong>@${esc(currentUser?.username || '')}</strong>`;
      }
      baseList = getMyPosts();
    } else if (activeViewMode === 'starred') {
      if (sectionTitle) sectionTitle.textContent = 'Starred Flows';
      if (viewBanner) {
        viewBanner.classList.add('show');
        viewBannerText.innerHTML = `★ <strong>Saved on Your Phone Storage</strong> — Starred flows &amp; AI news stay accessible here even after the feed refreshes`;
      }
      baseList = getStarredPosts();
    } else if (activeFilter === 'news') {
      const secMeta = getNewsSectorMeta(activeNewsSector);
      if (sectionTitle) {
        sectionTitle.textContent = activeNewsSector === 'all_news'
          ? 'Tech & AI News'
          : `News · ${secMeta.shortLabel}`;
      }
      if (viewBanner) viewBanner.classList.remove('show');
      baseList = getCombinedNewsColumnPosts();
    } else {
      if (sectionTitle) sectionTitle.textContent = activeBoardScope === 'following' ? 'Following' : 'The Board';
      if (viewBanner) viewBanner.classList.remove('show');
    }

    // Filter by category dropdown:
    let filtered;
    if (activeViewMode === 'starred') {
      const allowHotties = activeNewsSector === 'hotties' && isHottiesAgeVerified();
      filtered = activeFilter === 'all'
        ? baseList.filter(p => (allowHotties ? getRigidNewsCategoryKey(p) === 'hotties' : getRigidNewsCategoryKey(p) !== 'hotties'))
        : baseList.filter(p => (getEffectivePostCategory(p) === activeFilter || (activeFilter === 'news' && p.isAiNews)) && (allowHotties ? getRigidNewsCategoryKey(p) === 'hotties' : getRigidNewsCategoryKey(p) !== 'hotties'));
      if (activeFilter === 'news') {
        filtered = filtered.filter(p => doesPostMatchNewsSector(p, activeNewsSector));
      }
      if (activeBookmarkFolder && activeBookmarkFolder !== 'all') {
        filtered = filtered.filter(p => (bookmarkFoldersState.map?.[p.id] || '') === activeBookmarkFolder);
      }
      if (inlineBookmarkSearch.trim()) {
        const bq = inlineBookmarkSearch.trim().toLowerCase();
        if (_pfWasm) {
          const w = pfWasmCall('filter_news', JSON.stringify({
            q: bq,
            folder: 'all',
            items: filtered.map(p => ({ id: p.id, title: p.title || '', body: p.body || '', source: p.sourceName || p.alias || '', cat: getEffectivePostCategory(p) }))
          }));
          if (w) {
            try { const allow = new Set(JSON.parse(w)); filtered = filtered.filter(p => allow.has(p.id)); } catch (_) {}
          }
        } else {
          filtered = filtered.filter(p => matchesSearchQuery(p, bq));
        }
      }
    } else if (activeFilter === 'news') {
      if (activeNewsSector === 'hotties' && !isHottiesAgeVerified()) {
        openHottiesAgeVerificationModal();
        feed.innerHTML = `
          <div class="hotties-gate-card">
            <div style="font-size: 3.2rem; line-height: 1;">🔞</div>
            <div style="font-weight: 800; font-size: 1.25rem; color: #be123c;">Age Verification Required (18+)</div>
            <p style="max-width: 440px; opacity: 0.9; line-height: 1.55; font-size: 0.88rem;">
              The Hotties section contains glamour icons, mature editorial coverage, and adult lifestyle imagery intended exclusively for consenting adults (18+).
            </p>
            <div style="display: flex; gap: 0.75rem; flex-wrap: wrap; justify-content: center; margin-top: 0.5rem; width: 100%; max-width: 380px;">
              <button type="button" class="btn-age-confirm" onclick="openHottiesAgeVerificationModal()">
                🔞 Confirm 18+ to View
              </button>
              <button type="button" class="btn-age-decline" onclick="declineHottiesAgeVerification()">
                ← Return to All News
              </button>
            </div>
          </div>
        `;
        return;
      }
      filtered = activeViewMode === 'board'
        ? [...baseList]
        : baseList.filter(p => getEffectivePostCategory(p) === 'news' || p.isAiNews);

      // STRICT ISOLATION: doesPostMatchNewsSector strictly rejects Hotties items when in all_news or other categories
      filtered = filtered.filter(p => doesPostMatchNewsSector(p, activeNewsSector));
      if (activeNewsSector === 'all_news' && hiddenNewsCategoriesSet && hiddenNewsCategoriesSet.size > 0) {
        filtered = filtered.filter(p => !hiddenNewsCategoriesSet.has(getRigidNewsCategoryKey(p)));
      }
      if (inlineNewsSearch.trim()) {
        const nq = inlineNewsSearch.trim().toLowerCase();
        if (_pfWasm) {
          const w = pfWasmCall('filter_news', JSON.stringify({
            q: nq,
            folder: 'all',
            items: filtered.map(p => ({ id: p.id, title: p.title || '', body: p.body || '', source: p.sourceName || p.alias || '', cat: getRigidNewsCategoryKey(p) }))
          }));
          if (w) {
            try { const allow = new Set(JSON.parse(w)); filtered = filtered.filter(p => allow.has(p.id)); } catch (_) {}
          }
        } else {
          filtered = filtered.filter(p => matchesSearchQuery(p, nq));
        }
      }
    } else if (activeViewMode === 'board' && activeBoardScope === 'following') {
      // Following feed: flows from followed channels & followed creators + non-hotties news from followed topic channels
      const poolMap = new Map();
      baseList.forEach(p => {
        if (!p || !p.id || getRigidNewsCategoryKey(p) === 'hotties') return;
        const chSlug = resolvePostChannelSlug(p);
        const authorLower = String(p.authorUsername || '').toLowerCase();
        if ((chSlug && followedChannelsSet.has(chSlug)) || (authorLower && followedUsersSet.has(authorLower))) {
          poolMap.set(p.id, p);
        }
      });
      // Also surface latest briefs from followed topic channels (never Hotties)
      if (followedChannelsSet.size > 0) {
        getCombinedNewsColumnPosts().forEach(n => {
          if (!n || !n.id || getRigidNewsCategoryKey(n) === 'hotties') return;
          const chSlug = resolvePostChannelSlug(n);
          if (chSlug && followedChannelsSet.has(chSlug) && !poolMap.has(n.id)) {
            poolMap.set(n.id, n);
          }
        });
      }
      filtered = Array.from(poolMap.values());
    } else if (activeFilter === 'all') {
      filtered = baseList.filter(p => getEffectivePostCategory(p) !== 'news' && !p.isAiNews && p.docType !== 'ai_news' && getRigidNewsCategoryKey(p) !== 'hotties');
    } else {
      filtered = baseList.filter(p => getEffectivePostCategory(p) === activeFilter && !p.isAiNews && getRigidNewsCategoryKey(p) !== 'hotties');
    }

    // Filter by search bar (title, body, channel, or username)
    if (qLower) {
      filtered = filtered.filter(p => {
        if (activeNewsSector !== 'hotties' && getRigidNewsCategoryKey(p) === 'hotties') return false;
        const chSlug = resolvePostChannelSlug(p);
        if (chSlug && (`c/${chSlug}`).includes(qLower)) return true;
        return matchesSearchQuery(p, qLower);
      });
    }

    // Sort items via compiled Rust/WASM engine (with JS fallback until WASM is ready)
    const sortNow = Date.now();
    const sortMode = activeViewMode === 'starred'
      ? 'starred'
      : (activeFilter === 'news'
          ? (newsSortMode === 'personalized' ? 'news_personalized' : 'news_date')
          : activeBoardSort);
    let wasmSorted = false;
    if (_pfWasm && filtered.length > 1) {
      const wOrder = pfWasmCall('sort_posts', JSON.stringify({
        mode: sortMode,
        order: newsDateSortOrder || 'newest',
        now: sortNow,
        items: filtered.map(p => ({
          id: p.id,
          pinned: isPostPinned(p.id),
          pinnedAt: pinnedPostsMap[p.id]?.pinnedAt || 0,
          score: getPostVoteState(p).score,
          comments: getPostCommentsList(p).length,
          ts: getPostTimestampMs(p) || sortNow,
          personal: Number(p.personalizedScore) || 0,
          savedAt: starredPostsArchiveMap[p.id]?.starredAt || getPostTimestampMs(p) || sortNow
        }))
      }));
      if (wOrder) {
        try {
          const orderedIds = JSON.parse(wOrder);
          const byId = new Map(filtered.map(p => [p.id, p]));
          filtered = orderedIds.map(id => byId.get(id)).filter(Boolean);
          wasmSorted = true;
        } catch (_) {}
      }
    }
    if (!wasmSorted) {
      filtered.sort((a, b) => {
        if (activeViewMode === 'starred') {
          const aSaved = starredPostsArchiveMap[a.id]?.starredAt || getPostTimestampMs(a);
          const bSaved = starredPostsArchiveMap[b.id]?.starredAt || getPostTimestampMs(b);
          return bSaved - aSaved;
        }
        if (activeFilter !== 'news') {
          const aPinned = isPostPinned(a.id);
          const bPinned = isPostPinned(b.id);
          if (aPinned && !bPinned) return -1;
          if (!aPinned && bPinned) return 1;
          if (aPinned && bPinned) {
            return (pinnedPostsMap[b.id]?.pinnedAt || 0) - (pinnedPostsMap[a.id]?.pinnedAt || 0);
          }
          if (activeViewMode === 'board') {
            if (activeBoardSort === 'top') {
              const vDiff = getPostVoteState(b).score - getPostVoteState(a).score;
              if (vDiff !== 0) return vDiff;
            } else if (activeBoardSort === 'hot') {
              const hDiff = computeRedditHotScore(b) - computeRedditHotScore(a);
              if (Math.abs(hDiff) > 0.001) return hDiff;
            }
          }
        }
        if (activeFilter === 'news' && newsSortMode === 'personalized') {
          const sDiff = (b.personalizedScore || 0) - (a.personalizedScore || 0);
          if (Math.abs(sDiff) >= 8) return sDiff;
        }
        const aTime = getPostTimestampMs(a);
        const bTime = getPostTimestampMs(b);
        if (activeFilter === 'news' && newsDateSortOrder === 'oldest') {
          return aTime - bTime;
        }
        return bTime - aTime;
      });
    }

    feedCount.textContent = activeFilter === 'news' && activeViewMode === 'board'
      ? `${filtered.length} curated brief${filtered.length !== 1 ? 's' : ''}`
      : `${filtered.length} flow${filtered.length !== 1 ? 's' : ''}`;

    const isNewsActiveView = activeViewMode === 'board' && activeFilter === 'news';
    const isBoardSocialView = activeViewMode === 'board' && activeFilter !== 'news';
    document.getElementById('btnRefreshAiNews')?.classList.toggle('visible', isNewsActiveView);

    const viewerKey = currentUser ? currentUser.usernameLower : 'guest';
    const chSig = `${activeBoardScope}|${activeBoardSort}|${publicChannelsList.length}|${followedChannelsSet.size}|${followedUsersSet.size}`;
    const newsSig = isNewsActiveView ? `|n${aiNewsLastUpdated || 0}|${newsCustomizeOpen ? 1 : 0}|${inlineNewsSearch}|${Array.from(hiddenNewsCategoriesSet).sort().join(',')}` : '';
    const bmSig = activeViewMode === 'starred' ? `|bm${activeBookmarkFolder}:${inlineBookmarkSearch}:${bookmarkFoldersState.folders.join(',')}` : '';
    const nextFeedSignature = `${activeViewMode}|${activeFilter}|${activeNewsSector}|${chSig}${newsSig}${bmSig}|${isHottiesAgeVerified() ? 'hotties18ok' : 'hotties18lock'}|${newsSortMode}|${newsDateSortOrder}|${qLower}|${viewerKey}|${pendingDeleteConfirmId || ''}|` +
      filtered.map(p => `${p.id}:${p.editedAt || ''}:${isPostPinned(p.id) ? 1 : 0}:${(p.body || '').length}:${(p.title || '').length}`).join(',');

    // Seamless in-place update when only likes, votes, stars, comments changed
    if (
      feed.dataset.feedSignature === nextFeedSignature &&
      feed.querySelectorAll('.card').length === filtered.length &&
      filtered.length > 0
    ) {
      filtered.forEach(post => updateCardInteractionsInPlace(post));
      return;
    }

    feed.dataset.feedSignature = nextFeedSignature;

    const fragment = document.createDocumentFragment();

    // Instagram-style Horizontal Public Channels Stories Rail + Reddit Scope/Sort Bar on Board view
    if (isBoardSocialView) {
      const storiesWrap = document.createElement('section');
      storiesWrap.className = 'channel-stories-wrap';
      storiesWrap.setAttribute('aria-label', 'Public Channels');
      const followedCount = followedChannelsSet.size;
      const orderedChannels = [...(publicChannelsList || [])].sort((a, b) => {
        const af = followedChannelsSet.has(a.slug) ? 1 : 0;
        const bf = followedChannelsSet.has(b.slug) ? 1 : 0;
        if (bf !== af) return bf - af;
        return (Number(b.memberCount) || 0) - (Number(a.memberCount) || 0);
      });
      storiesWrap.innerHTML = `
        <div class="channel-stories-header">
          <div>
            <span class="channel-stories-title">Public Channels</span>
            <span class="channel-stories-meta"> · ${publicChannelsList.length} live${followedCount > 0 ? ` · ${followedCount} following` : ''}</span>
          </div>
          <button type="button" class="channel-stories-explore" onclick="openChannelsDirectory()">Explore all →</button>
        </div>
        <div class="channel-stories-rail">
          <button type="button" class="channel-story-item" onclick="openCreateChannelModal()" title="Create a new public channel">
            <span class="channel-story-ring is-create">
              <span class="channel-story-avatar">+</span>
            </span>
            <span class="channel-story-label">New</span>
            <span class="channel-story-sub">Create</span>
          </button>
          ${orderedChannels.map(ch => {
            const isF = followedChannelsSet.has(ch.slug);
            return `
              <button type="button" class="channel-story-item" onclick="openPublicChannel('${esc(ch.slug)}')" title="${esc(ch.name)} — c/${esc(ch.slug)}">
                <span class="channel-story-ring ${isF ? 'is-following' : ''}">
                  <span class="channel-story-avatar" style="background:${esc(ch.accent || '#c84b2f')};">${esc(ch.icon || '✦')}</span>
                  ${isF ? `<span class="channel-story-check" aria-hidden="true">✓</span>` : ''}
                </span>
                <span class="channel-story-label">c/${esc(ch.slug)}</span>
                <span class="channel-story-sub">${Number(ch.memberCount || 0).toLocaleString()}</span>
              </button>
            `;
          }).join('')}
        </div>
      `;
      fragment.appendChild(storiesWrap);

      const toolbar = document.createElement('div');
      toolbar.className = 'social-feed-toolbar';
      const totalFollowing = followedChannelsSet.size + followedUsersSet.size;
      toolbar.innerHTML = `
        <div class="social-seg-group" role="tablist" aria-label="Feed Scope">
          <button type="button" class="social-seg-btn ${activeBoardScope === 'all' ? 'active' : ''}" onclick="setBoardScope('all')">All Flows</button>
          <button type="button" class="social-seg-btn ${activeBoardScope === 'following' ? 'active' : ''}" onclick="setBoardScope('following')">Following${totalFollowing > 0 ? ` (${totalFollowing})` : ''}</button>
          <button type="button" class="social-seg-btn" onclick="setBoardScope('channels')">Channels</button>
        </div>
        <div class="social-seg-group" role="tablist" aria-label="Sort Posts">
          <button type="button" class="social-seg-btn ${activeBoardSort === 'hot' ? 'active' : ''}" onclick="setBoardSort('hot')">Hot</button>
          <button type="button" class="social-seg-btn ${activeBoardSort === 'new' ? 'active' : ''}" onclick="setBoardSort('new')">New</button>
          <button type="button" class="social-seg-btn ${activeBoardSort === 'top' ? 'active' : ''}" onclick="setBoardSort('top')">Top</button>
        </div>
      `;
      fragment.appendChild(toolbar);
    }

    if (isNewsActiveView) {
      fragment.appendChild(buildAiPersonalizationBannerElement());
    }

    if (activeViewMode === 'starred') {
      const bmBar = document.createElement('div');
      bmBar.className = 'bm-folders-bar';
      const allStarredCount = getStarredPosts().filter(p => isHottiesAgeVerified() || getRigidNewsCategoryKey(p) !== 'hotties').length;
      bmBar.innerHTML = `
        <button type="button" class="bm-folder-chip ${activeBookmarkFolder === 'all' ? 'active' : ''}" onclick="setActiveBookmarkFolder('all')">All Saved (${allStarredCount})</button>
        ${(bookmarkFoldersState.folders || []).map(f => {
          const count = Object.values(bookmarkFoldersState.map || {}).filter(v => v === f).length;
          return `<button type="button" class="bm-folder-chip ${activeBookmarkFolder === f ? 'active' : ''}" onclick="setActiveBookmarkFolder('${esc(f)}')">📁 ${esc(f)}${count > 0 ? ` (${count})` : ''}</button>`;
        }).join('')}
        <button type="button" class="bm-folder-chip" onclick="createBookmarkFolder()" title="Create custom bookmark folder">+ Folder</button>
      `;
      const bmSearchWrap = document.createElement('div');
      bmSearchWrap.className = 'pf-inline-search-wrap';
      bmSearchWrap.innerHTML = `
        <input
          type="text"
          id="inlineBookmarkSearchInput"
          class="pf-inline-search-input"
          placeholder="Search saved flows, notes, or headlines…"
          value="${esc(inlineBookmarkSearch)}"
          oninput="handleInlineBookmarkSearch(this.value)"
        />
        ${inlineBookmarkSearch ? `<button type="button" class="pf-inline-search-clear" onclick="handleInlineBookmarkSearch('')" aria-label="Clear saved search">✕</button>` : ''}
      `;
      fragment.appendChild(bmBar);
      fragment.appendChild(bmSearchWrap);
    }

    if (filtered.length === 0) {
      if (isNewsActiveView && isRefreshingAiNews && !inlineNewsSearch.trim()) {
        const skelWrap = document.createElement('div');
        skelWrap.innerHTML = pfWasmCall('skeleton_cards', '4') || '<div class="empty-state"><p>Loading live news…</p></div>';
        fragment.appendChild(skelWrap);
        feed.replaceChildren(fragment);
        shouldAnimateFeedCards = false;
        return;
      }
      const emptyEl = document.createElement('div');
      emptyEl.className = 'empty-state';
      if (isBoardSocialView && activeBoardScope === 'following') {
        emptyEl.innerHTML = `
          <span class="empty-icon">✦</span>
          <p>Your Following feed is quiet. Follow public channels like <strong>c/gaming</strong>, <strong>c/cinema</strong>, or creators to build your personal feed.</p>
          <button type="button" class="btn-create-channel-primary" style="margin-top:0.75rem;" onclick="openChannelsDirectory()">Discover Public Channels →</button>
        `;
      } else {
        const activeQ = isNewsActiveView ? (inlineNewsSearch || searchQuery) : (activeViewMode === 'starred' ? (inlineBookmarkSearch || searchQuery) : searchQuery);
        const emptyMsg = activeQ
          ? `No items matching "${esc(activeQ)}".`
          : (activeFilter === 'news' && activeViewMode === 'board'
              ? 'No Tech & AI news briefs loaded yet. Click the refresh button to load!'
              : (activeViewMode === 'my-flows'
                  ? 'You have not posted any flows yet. Click + to publish one!'
                  : (activeViewMode === 'starred'
                      ? 'You have not starred any flows or news yet. Tap ☆ on any flow or AI news brief to store it in your phone storage!'
                      : 'No flows here yet. Click + to share a thought!')));
        emptyEl.innerHTML = `<span class="empty-icon">${activeFilter === 'news' ? '📰' : (activeViewMode === 'starred' ? '⭐' : '📋')}</span><p>${emptyMsg}</p>`;
      }
      fragment.appendChild(emptyEl);
      feed.replaceChildren(fragment);
      shouldAnimateFeedCards = false;
      return;
    }

    const animateThisRender = shouldAnimateFeedCards;
    shouldAnimateFeedCards = false;

    let lastDateGroupLabel = null;
    filtered.forEach((post, i) => {
      if (activeFilter === 'news' && activeViewMode === 'board' && newsSortMode === 'date') {
        const postMs = getPostTimestampMs(post);
        const groupLabel = formatNewsDateGroupLabel(postMs);
        if (groupLabel !== lastDateGroupLabel) {
          lastDateGroupLabel = groupLabel;
          const dateDivider = document.createElement('div');
          dateDivider.className = 'news-date-group-header';
          dateDivider.innerHTML = `
            <span class="news-date-group-pill">📅 ${esc(groupLabel)}</span>
            <span class="news-date-group-line"></span>
          `;
          fragment.appendChild(dateDivider);
        }
      }
      const card = makeCard(post, i, animateThisRender);
      fragment.appendChild(card);
    });
    feed.replaceChildren(fragment);
    scheduleFramerCardStagger(feed, {
      selector: '.card',
      viewKey: `${activeViewMode}|${activeFilter}|${activeBoardScope}|${activeBoardSort}|${activeNewsSector}|${newsSortMode}|${qLower}`,
      staggerStep: 0.055,
      startDelay: 0.015,
      yOffset: 22,
      fromScale: 0.976,
      forceAll: animateThisRender
    });

    // Pre-warm the opposite column's DOM cards during idle time so switching Board <-> News is <1ms
    scheduleIdleCardPrewarm();
  }

  function formatHostname(url) {
    const w = pfWasmCall('hostname', String(url || ''));
    if (w !== null && w !== '') return w;
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (e) {
      return url;
    }
  }

  function renderCommentsListHTML(post) {
    const comments = getPostCommentsList(post);
    if (comments.length === 0) {
      return `<div style="font-family: var(--mono); font-size: 0.68rem; color: var(--ink-muted);">No replies yet. Double-tap to like · Triple-tap to reply.</div>`;
    }

    const byId = new Map();
    const childrenByParent = new Map();
    const roots = [];

    comments.forEach((c, idx) => {
      const cid = c.docId || c.id || `legacy_${post.id}_${idx}`;
      const norm = { ...c, docId: cid, id: cid };
      byId.set(cid, norm);
    });

    byId.forEach(c => {
      const pId = c.parentCommentId;
      if (pId && byId.has(pId) && pId !== c.docId) {
        if (!childrenByParent.has(pId)) childrenByParent.set(pId, []);
        childrenByParent.get(pId).push(c);
      } else {
        roots.push(c);
      }
    });

    const actorKey = getCurrentActorKey();

    function renderNodeHTML(c, depth) {
      const commentIsDev = isDeveloperUser(c.authorUsername || c.author);
      const cAvatar = (c.authorUsername && usersDirectory[c.authorUsername]?.avatar) || c.authorAvatar || '';
      const canDelComment = Boolean(c.docId && currentUser && isDeveloperUser(currentUser.usernameLower));
      const cTime = c.createdAt ? formatTime(new Date(c.createdAt)) : '';
      const parentComment = c.parentCommentId ? byId.get(c.parentCommentId) : null;
      const replyToName = c.replyToAuthor || (parentComment ? parentComment.author : '');
      const cLikes = getCommentLikesList(c.docId);
      const cLikedByMe = cLikes.includes(actorKey);
      const children = childrenByParent.get(c.docId) || [];
      const cappedDepth = Math.min(depth, 4);
      const isCollapsed = collapsedCommentIdsSet.has(c.docId);

      function countSubtreeReplies(cid) {
        const kids = childrenByParent.get(cid) || [];
        return kids.reduce((acc, k) => acc + 1 + countSubtreeReplies(k.docId), 0);
      }
      const subtreeCount = children.length > 0 ? countSubtreeReplies(c.docId) : 0;

      const childrenHTML = children.length > 0
        ? `<div class="comment-children depth-${Math.min(depth + 1, 4)}">
             ${children.map(child => renderNodeHTML(child, depth + 1)).join('')}
           </div>`
        : '';

      return `
        <div class="comment-thread-node ${isCollapsed ? 'is-collapsed' : ''}" data-depth="${cappedDepth}">
          <div class="comment-item ${commentIsDev ? 'comment-developer' : ''} ${depth > 0 ? 'is-nested-reply' : ''}" data-comment-id="${esc(c.docId)}" data-post-id="${esc(post.id)}" data-comment-author="${esc(c.author || 'Anonymous')}">
            <span class="clickable-profile" onclick="openUserProfileModal('${esc(c.author || 'Anonymous')}', '${esc(c.authorUsername || '')}', event)" title="View @${esc(c.author || 'Anonymous')} profile">
              ${renderAvatarHTML(c.author || 'Anonymous', cAvatar, 'avatar-sm', commentIsDev)}
            </span>
            <div class="comment-content">
              <div class="comment-header">
                <span class="comment-author clickable-profile" onclick="openUserProfileModal('${esc(c.author || 'Anonymous')}', '${esc(c.authorUsername || '')}', event)" title="View @${esc(c.author || 'Anonymous')} profile">
                  <span>${c.authorUsername ? '@' : ''}${esc(c.author || 'Anonymous')}</span>
                  ${commentIsDev ? `<span class="dev-badge">⚡ Developer</span>` : ''}
                  ${depth > 0 && replyToName ? `<span class="comment-reply-to-badge">↳ @${esc(replyToName)}</span>` : ''}
                  ${depth > 0 ? `<span class="comment-depth-pill">L${depth}</span>` : ''}
                </span>
                <span style="display:inline-flex; align-items:center; gap:0.35rem;">
                  ${children.length > 0 ? `<button type="button" class="btn-thread-collapse" onclick="toggleCollapseCommentThread('${esc(c.docId)}', '${esc(post.id)}', event)" title="${isCollapsed ? 'Expand replies' : 'Collapse replies'}">${isCollapsed ? `+ ${subtreeCount}` : '−'}</button>` : ''}
                  <span class="comment-time">${cTime}</span>
                  ${canDelComment ? `<button class="btn-comment-del" onclick="deleteComment('${post.id}', '${esc(c.docId)}')" title="Delete comment">✕</button>` : ''}
                </span>
              </div>
              <div class="comment-text">${formatRichTextWithMentions(c.text)}</div>
              <div class="comment-actions-row">
                <button type="button" class="btn-comment-action ${cLikedByMe ? 'liked' : ''}" id="clike-btn-${esc(c.docId)}" onclick="toggleCommentLike('${esc(c.docId)}', '${esc(post.id)}')" title="Like reply (or double-tap)">
                  <span>${cLikedByMe ? '♥' : '♡'}</span>
                  <span>${cLikes.length > 0 ? cLikes.length : 'Like'}</span>
                </button>
                <button type="button" class="btn-comment-action" onclick="startReplyToComment('${esc(post.id)}', '${esc(c.docId)}', '${esc(c.author || 'Anonymous')}')" title="Reply to @${esc(c.author || 'Anonymous')} (or triple-tap)">
                  <span>↩</span>
                  <span>Reply</span>
                </button>
              </div>
            </div>
          </div>
          ${childrenHTML}
        </div>
      `;
    }

    const itemsHTML = roots.map(r => renderNodeHTML(r, 0)).join('');
    return `<div class="comments-list">${itemsHTML}</div>`;
  }

  function updateCardInteractionsInPlace(post) {
    if (!post || !post.id) return;
    cardDomCache.delete(post.id);
    const likes = getPostLikesList(post);
    const isLiked = likes.includes(getCurrentActorKey());
    const likeBtn = document.getElementById(`like-btn-${post.id}`);
    if (likeBtn) {
      likeBtn.classList.toggle('liked', isLiked);
      likeBtn.innerHTML = `
        <span class="like-heart-icon">${isLiked ? '♥' : '♡'}</span>
        <span>${likes.length > 0 ? likes.length : 'Like'}</span>
      `;
    }

    const voteState = getPostVoteState(post);
    const upBtn = document.getElementById(`vote-up-${post.id}`);
    const downBtn = document.getElementById(`vote-down-${post.id}`);
    const scoreEl = document.getElementById(`vote-score-${post.id}`);
    if (upBtn) upBtn.classList.toggle('up-active', voteState.userVote === 1);
    if (downBtn) downBtn.classList.toggle('down-active', voteState.userVote === -1);
    if (scoreEl) {
      scoreEl.textContent = String(voteState.score);
      scoreEl.classList.toggle('up-active', voteState.userVote === 1);
      scoreEl.classList.toggle('down-active', voteState.userVote === -1);
    }

    const isStarred = isPostStarredByCurrentUser(post.id);
    const starBtn = document.getElementById(`star-btn-${post.id}`);
    if (starBtn) {
      starBtn.classList.toggle('starred', isStarred);
      starBtn.textContent = isStarred ? '★' : '☆';
      starBtn.title = isStarred ? 'Saved on phone storage (Tap to unstar)' : 'Star & save to phone storage';
      starBtn.setAttribute('aria-label', isStarred ? 'Unstar this flow' : 'Star this flow');
    }

    const comments = getPostCommentsList(post);
    const replyBtn = document.getElementById(`reply-count-btn-${post.id}`);
    if (replyBtn) {
      replyBtn.innerHTML = `
        <span>💬</span>
        <span>${comments.length > 0 ? `${comments.length} Repl${comments.length !== 1 ? 'ies' : 'y'}` : 'Reply'}</span>
      `;
    }

    const commentsWrap = document.getElementById(`comments-list-wrap-${post.id}`);
    if (commentsWrap) {
      const nextCommentsHTML = renderCommentsListHTML(post);
      if (commentsWrap.innerHTML !== nextCommentsHTML) {
        commentsWrap.innerHTML = nextCommentsHTML;
      }
    }

    const pollWrap = document.getElementById(`poll-wrap-${post.id}`);
    if (pollWrap && postPollsMap[post.id]) {
      pollWrap.innerHTML = buildPollCardInnerHTML(post.id, postPollsMap[post.id]);
    }
  }

  function buildPollCardInnerHTML(postId, poll) {
    if (!poll || !Array.isArray(poll.options) || poll.options.length < 2) return '';
    const totalVotes = Number(poll.totalVotes) || poll.options.reduce((a, o) => a + (Number(o.count) || 0), 0);
    const expired = Boolean(poll.expiresAt && Date.now() > Number(poll.expiresAt));
    const userVoted = poll.userVoteOptionId || null;
    const expiryLabel = poll.expiresAt
      ? (expired ? 'Closed' : `Ends ${formatTime(new Date(Number(poll.expiresAt)))}`)
      : 'Open poll';
    if (_pfWasm) {
      const w = pfWasmCall('poll_html', JSON.stringify({
        postId: String(postId || ''),
        question: poll.question || '',
        totalVotes,
        expired,
        userVoteOptionId: userVoted,
        expiryLabel,
        options: poll.options.map(o => ({ id: String(o.id || ''), text: String(o.text || ''), count: Number(o.count) || 0 }))
      }));
      if (w !== null) return w;
    }
    const showBars = Boolean(userVoted || expired || totalVotes > 0);
    return `
      ${poll.question ? `<div class="pf-poll-question">📊 ${esc(poll.question)}</div>` : ''}
      ${poll.options.map(opt => {
        const count = Number(opt.count) || 0;
        const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
        const isVoted = userVoted === opt.id;
        return `
          <button type="button" class="pf-poll-option ${isVoted ? 'voted' : ''}" onclick="voteOnPostPoll('${esc(postId)}', '${esc(opt.id)}', event)">
            ${showBars ? `<span class="pf-poll-bar" style="width:${pct}%;"></span>` : ''}
            <span class="pf-poll-opt-label">${isVoted ? '✓ ' : ''}${esc(opt.text)}</span>
            ${showBars ? `<span class="pf-poll-opt-pct">${pct}%</span>` : ''}
          </button>
        `;
      }).join('')}
      <div class="pf-poll-meta">${totalVotes.toLocaleString()} vote${totalVotes !== 1 ? 's' : ''} · ${esc(expiryLabel)}</div>
    `;
  }

  function splitAiNewsIntroAndFull(bodyText) {
    const clean = cleanRoboticNewsBodyClient(bodyText);
    if (!clean) return { intro: '', hasMore: false, full: '' };
    const paragraphs = clean.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    if (paragraphs.length > 2) {
      return {
        intro: paragraphs.slice(0, 2).join('\n\n'),
        hasMore: true,
        full: clean
      };
    }
    if (paragraphs.length === 2) {
      return {
        intro: clean,
        hasMore: false,
        full: clean
      };
    }
    if (clean.length > 520) {
      const cut = clean.slice(0, 480).replace(/\s+\S*$/, '') + '…';
      return {
        intro: cut,
        hasMore: true,
        full: clean
      };
    }
    return { intro: clean, hasMore: false, full: clean };
  }

  function scheduleIdleCardPrewarm() {
    // Intentionally lightweight no-op so main thread stays 100% free during tab/view switches
  }

  function makeCard(post, i, animateCard = false) {
    const isAiNewsCard = Boolean(post.isAiNews || post.summarizedByAi || post.docType === 'ai_news');
    const postAuthorIsDev = !isAiNewsCard && isDeveloperUser(post.authorUsername || post.alias);
    const effectiveCategory = getEffectivePostCategory(post);
    const displayCategory = isAiNewsCard
      ? 'news'
      : ((effectiveCategory === 'updates' && postAuthorIsDev) ? 'updates' : (post.tag || 'other'));
    const pinned = isPostPinned(post.id);
    const viewerIsDev = Boolean(currentUser && isDeveloperUser(currentUser.usernameLower));

    const likes = getPostLikesList(post);
    const isLiked = likes.includes(getCurrentActorKey());
    const isStarred = isPostStarredByCurrentUser(post.id);
    const comments = getPostCommentsList(post);
    const commentLikesCount = comments.reduce((acc, c) => acc + getCommentLikesList(c.docId || c.id).length, 0);
    const isCommentsOpen = openCommentsSet.has(post.id);
    const isExpanded = expandedFlowsSet.has(post.id);
    const isConfirmingDelete = pendingDeleteConfirmId === post.id;
    const reportCount = (reportsByPost[post.id] || []).length;
    const liveAvatar = (post.authorUsername && usersDirectory[post.authorUsername]?.avatar) || post.authorAvatar || '';
    const postChannelSlug = resolvePostChannelSlug(post);
    const postChannelObj = postChannelSlug ? getChannelBySlug(postChannelSlug) : null;
    const authorLowerKey = (!isAiNewsCard && post.authorUsername) ? String(post.authorUsername).toLowerCase() : '';
    const canFollowAuthor = Boolean(authorLowerKey && (!currentUser || currentUser.usernameLower !== authorLowerKey));
    const isFollowingAuthor = Boolean(authorLowerKey && followedUsersSet.has(authorLowerKey));
    const voteState = getPostVoteState(post);

    const baseCardClass = 'card'
      + (postAuthorIsDev ? ' card-developer' : '')
      + (pinned ? ' card-pinned' : '')
      + (isAiNewsCard ? ' card-ai-news' : '');

    const postPoll = postPollsMap[post.id] || null;
    const postGallery = Array.isArray(postGalleriesMap[post.id]) ? postGalleriesMap[post.id] : [];
    const postPreview = postLinkPreviewsMap[post.id] || null;
    const pollSig = postPoll ? `${postPoll.totalVotes || 0}:${postPoll.userVoteOptionId || ''}` : '';

    const isPinnedInChannel = Boolean(postChannelObj && (channelMetaBySlug[postChannelObj.slug]?.pinnedPostIds || []).includes(post.id));
    const canModPostChannel = Boolean(!isAiNewsCard && postChannelObj && isChannelMod(postChannelObj));
    const assignedFolder = bookmarkFoldersState.map?.[post.id] || '';
    const badgesSig = authorLowerKey ? `${verifiedUsersMap[authorLowerKey] ? 1 : 0}:${isChannelMod(postChannelObj) ? 1 : 0}` : '';

    const cardSig = `${post.id}|${post.editedAt || ''}|${(post.body || '').length}|${(post.title || '').length}|${(post.imageUrl || '').length}|${(post.videoUrl || '').length}|${postGallery.length}|${postPreview ? 1 : 0}|${pollSig}|${pinned ? 1 : 0}|${isPinnedInChannel ? 1 : 0}|${badgesSig}|${viewerIsDev ? 1 : 0}|${currentUser ? currentUser.usernameLower : 'guest'}|${isLiked ? 1 : 0}:${likes.length}|${voteState.score}:${voteState.userVote}|${postChannelSlug}|${isFollowingAuthor ? 1 : 0}|${isStarred ? 1 : 0}|${comments.length}:${commentLikesCount}|${isCommentsOpen ? 1 : 0}|${isExpanded ? 1 : 0}|${isConfirmingDelete ? 1 : 0}|${reportCount}|${liveAvatar.length}|${activeViewMode === 'starred' ? 1 : 0}:${assignedFolder}`;

    const cached = cardDomCache.get(post.id);
    if (cached && cached.sig === cardSig && cached.el && (!cached.el.parentElement || cached.el.parentElement.id === 'feed')) {
      const reusedDiv = cached.el;
      reusedDiv.className = baseCardClass;
      reusedDiv.style.animationDelay = '';
      return reusedDiv;
    }

    const div = document.createElement('div');
    div.id = `card-${post.id}`;
    div.setAttribute('data-post-id', post.id);
    div.className = baseCardClass;

    const displayBody = post.hasEmptyBody ? '' : (isAiNewsCard ? cleanRoboticNewsBodyClient(post.body || '') : (post.body || ''));
    const aiSplit = isAiNewsCard ? splitAiNewsIntroAndFull(displayBody) : null;
    const isLong = isAiNewsCard ? Boolean(aiSplit && aiSplit.hasMore) : (displayBody.length > 400);
    const hasImage = Boolean(!isAiNewsCard && post.imageUrl);
    const hasLink = Boolean(post.linkUrl);
    const attachmentCount = (hasImage ? 1 : 0) + (hasLink ? 1 : 0);
    const hasExpandable = !isAiNewsCard && isLong;
    const postMs = getPostTimestampMs(post);
    const rawTs = postMs ? new Date(postMs) : null;
    const timeAgo = rawTs ? formatTime(rawTs) : 'just now';
    const formattedFullDate = postMs ? formatNewsFullDate(postMs) : '';

    const rawAlias = post.alias || '';
    const authorName = isAiNewsCard
      ? ((rawAlias && rawAlias !== 'Paper Flow AI Desk') ? rawAlias : 'Paper Flow AI News')
      : (rawAlias || 'Anonymous');
    const avatarHTML = isAiNewsCard
      ? `<div class="avatar" style="padding:0; overflow:hidden; border-color: #c84b2f; background: #1a1209;"><img src="/pwa-192x192.png" alt="Paper Flow AI News" style="width:100%; height:100%; object-fit:cover; display:block;" onerror="this.onerror=null;this.src='/icon.svg';" /></div>`
      : renderAvatarHTML(authorName, liveAvatar, '', postAuthorIsDev);

    const canEdit = !isAiNewsCard && canCurrentUserEditPost(post);
    const canDelete = !isAiNewsCard && canCurrentUserDeletePost(post);

    let newsHeroBannerHTML = '';
    if (isAiNewsCard || displayCategory === 'news') {
      const bInfo = resolveNewsBannerInfo(post);
      const safeBanner = esc(bInfo.bannerUrl);
      const safeFallback = esc(bInfo.fallbackUrl);
      const safeSvgFallback = esc(bInfo.svgFallbackUrl);
      const safeTopic = esc(bInfo.topicLabel);
      const safeSource = esc(post.sourceName || (post.linkUrl ? formatHostname(post.linkUrl) : 'Verified Source'));
      const showMatchCue = Boolean(
        isAiNewsCard &&
        newsSortMode === 'personalized' &&
        post.matchReason &&
        post.categoryKey !== 'hotties' &&
        activeNewsSector !== 'hotties'
      );
      const secondaryPillText = showMatchCue
        ? `✨ ${esc(post.matchReason)}`
        : '📖 Full Briefing · Verified';
      newsHeroBannerHTML = `
        <div class="news-hero-banner-wrap" onclick="openLightbox('${safeBanner}')" title="Tap to view full banner image">
          <img class="news-hero-banner-img" src="${safeBanner}" alt="${esc(post.title || 'Tech & AI News Banner')}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="if(!this.dataset.triedFallback){this.dataset.triedFallback='1';this.src='${safeFallback}';}else{this.onerror=null;this.src='${safeSvgFallback}';}" />
          <div class="news-hero-gradient-overlay"></div>
          <div class="news-hero-badges-top">
            <span class="news-hero-topic-pill">✦ ${safeTopic}</span>
            <span class="news-spicy-pill">${secondaryPillText}</span>
          </div>
          <div class="news-hero-caption-bottom">
            <span>📰 ${safeSource}</span>
            <span>Tap to expand ⤢</span>
          </div>
        </div>
      `;
    }

    let mediaHTML = '';
    const effectivePhotos = (!isAiNewsCard && postGallery.length > 0)
      ? postGallery
      : (hasImage ? [post.imageUrl] : []);
    if (effectivePhotos.length >= 2) {
      mediaHTML = `
        <div class="ig-carousel" id="media-${post.id}">
          <div class="ig-carousel-track" id="carousel-track-${post.id}" onscroll="updateCarouselIndicators(this, '${esc(post.id)}')">
            ${effectivePhotos.map((src, idx) => {
              const safeSrc = esc(src);
              return `<div class="ig-carousel-slide"><img src="${safeSrc}" alt="${esc(post.title || 'Flow photo')} (${idx + 1}/${effectivePhotos.length})" loading="lazy" decoding="async" referrerpolicy="no-referrer" onclick="openLightbox('${safeSrc}')" onerror="this.parentElement.style.display='none'" /></div>`;
            }).join('')}
          </div>
          <span class="ig-carousel-counter" id="carousel-counter-${post.id}">1/${effectivePhotos.length}</span>
          <button type="button" class="ig-carousel-arrow prev" onclick="slideCardCarousel('${esc(post.id)}', -1, event)" aria-label="Previous photo">‹</button>
          <button type="button" class="ig-carousel-arrow next" onclick="slideCardCarousel('${esc(post.id)}', 1, event)" aria-label="Next photo">›</button>
          <div class="ig-carousel-dots" id="carousel-dots-${post.id}">
            ${effectivePhotos.map((_, idx) => `<span class="ig-carousel-dot ${idx === 0 ? 'active' : ''}"></span>`).join('')}
          </div>
        </div>`;
    } else if (effectivePhotos.length === 1) {
      const safeSrc = esc(effectivePhotos[0]);
      mediaHTML = `
        <div class="card-media ig-showcase" id="media-${post.id}">
          <img src="${safeSrc}" alt="${esc(post.title || 'Flow photo attachment')}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onclick="openLightbox('${safeSrc}')" onerror="this.parentElement.style.display='none'" />
        </div>`;
    }
    if (!isAiNewsCard && post.videoUrl) {
      const safeVid = esc(post.videoUrl);
      mediaHTML += `
        <div class="card-video-wrap" id="video-${post.id}">
          <video src="${safeVid}" controls playsinline preload="metadata"></video>
        </div>`;
    }

    let linkHTML = '';
    if (!isAiNewsCard && postPreview && postPreview.url) {
      const safeUrl = esc(postPreview.url);
      const safeImg = postPreview.image ? esc(postPreview.image) : '';
      const safeSite = esc(postPreview.siteName || postPreview.domain || formatHostname(postPreview.url));
      const safeTitle = esc(post.linkTitle || postPreview.title || postPreview.url);
      const safeDesc = esc(postPreview.description || '');
      linkHTML = `
        <a class="pf-link-preview" href="${safeUrl}" target="_blank" rel="noopener noreferrer" onclick="recordUserNewsInteraction(findPostAnywhere('${esc(post.id)}'), 'read')">
          ${safeImg ? `<img class="pf-link-preview-img" src="${safeImg}" alt="${safeTitle}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` : ''}
          <div class="pf-link-preview-body">
            <div class="pf-link-preview-site">🔗 ${safeSite}</div>
            <div class="pf-link-preview-title">${safeTitle}</div>
            ${safeDesc ? `<div class="pf-link-preview-desc">${safeDesc}</div>` : ''}
          </div>
        </a>`;
    } else if (hasLink) {
      const safeUrl = esc(post.linkUrl);
      const sourceLabel = post.sourceName ? `${post.sourceName} — ` : '';
      const displayTitle = esc(isAiNewsCard ? `Reference Link: ${sourceLabel}${post.linkTitle || post.title || post.linkUrl}` : (post.linkTitle || post.linkUrl));
      const domain = esc(formatHostname(post.linkUrl));
      linkHTML = `
        <a class="card-link-attachment" href="${safeUrl}" target="_blank" rel="noopener noreferrer" onclick="recordUserNewsInteraction(findPostAnywhere('${esc(post.id)}'), 'read')">
          <div class="card-link-left">
            <span class="card-link-title">🔗 ${displayTitle}</span>
            <span class="card-link-domain">${domain}</span>
          </div>
          <span class="card-link-arrow">${isAiNewsCard ? 'Ref ↗' : 'Open ↗'}</span>
        </a>`;
    }

    const pollHTML = postPoll
      ? `<div class="pf-poll-card" id="poll-wrap-${post.id}">${buildPollCardInnerHTML(post.id, postPoll)}</div>`
      : '';

    const attachmentCornerHTML = '';

    const activeReplyTarget = activeReplyTargetByPost[post.id] || null;
    const commentPlaceholder = activeReplyTarget
      ? `Reply to @${esc(activeReplyTarget.author)}…`
      : (currentUser
          ? `Reply as @${esc(currentUser.username)}…`
          : 'Sign in to write a reply…');

    const phoneSavedBadgeHTML = (isStarred && (activeViewMode === 'starred' || post.savedOnPhone || post.isSavedInPhoneStorage || starredPostsArchiveMap[post.id]))
      ? `<span class="phone-saved-pill" title="Saved permanently in your phone storage">📱 Saved on Phone</span>`
      : '';

    const bodySectionHTML = displayBody
      ? (isAiNewsCard
          ? `<div class="ai-summary-box">
               <div class="card-body" id="body-${post.id}" style="margin-bottom:0; line-height:1.72; white-space:pre-line;">${esc(isExpanded ? aiSplit.full : aiSplit.intro)}</div>
               ${aiSplit.hasMore ? `<button type="button" class="btn-ai-readmore" id="ai-readmore-btn-${post.id}" onclick="toggleExpand('${post.id}', this)"><span>${isExpanded ? 'Show concise view ↑' : 'Read complete analysis ↓'}</span></button>` : ''}
             </div>`
          : `<div class="card-body ${(isLong && !isExpanded) ? 'collapsed' : ''}" id="body-${post.id}">${formatRichTextWithMentions(displayBody)}</div>`)
      : '';

    const authorBadgesInlineHTML = (!isAiNewsCard && authorLowerKey) ? renderUserBadgesHTML(authorLowerKey, true) : '';
    const authorKarmaInlineHTML = (!isAiNewsCard && authorLowerKey) ? (() => {
      const k = computeUserKarmaAndStats(authorLowerKey).karma;
      return k > 0 ? `<span class="pf-karma-inline" title="Creator Karma">${k}★</span>` : '';
    })() : '';
    const readTimePillHTML = isAiNewsCard ? `<span class="news-read-time-pill">⏱ ${computeReadingTimeLabel(displayBody)}</span>` : '';
    const folderSelectHTML = (activeViewMode === 'starred' && isStarred)
      ? `<select class="bm-folder-select" onchange="assignStarredPostToFolder('${esc(post.id)}', this.value, event)" onclick="event.stopPropagation()" aria-label="Save to folder">
           <option value="">No Folder</option>
           ${(bookmarkFoldersState.folders || []).map(f => `<option value="${esc(f)}" ${assignedFolder === f ? 'selected' : ''}>📁 ${esc(f)}</option>`).join('')}
         </select>`
      : '';

    div.innerHTML = `
      ${pinned ? `<div class="pinned-ribbon">📌 Pinned by Developer</div>` : (isPinnedInChannel && activeViewMode === 'channel' ? `<div class="channel-pin-ribbon">📌 Pinned in c/${esc(postChannelObj.slug)}</div>` : '')}
      <div class="card-top-bar">
        <div class="card-author ${isAiNewsCard ? '' : 'clickable-profile'}" ${isAiNewsCard ? '' : `onclick="openUserProfileModal('${esc(authorName)}', '${esc(post.authorUsername || '')}', event)" title="View @${esc(authorName)} profile"`}>
          ${avatarHTML}
          <div class="card-author-info">
            <div class="card-author-name ${postAuthorIsDev ? 'is-dev' : ''}" style="display:flex; align-items:center; gap:0.35rem; flex-wrap:wrap;">
              ${postChannelObj ? `<button type="button" class="card-channel-link" onclick="event.stopPropagation(); openPublicChannel('${esc(postChannelObj.slug)}')">c/${esc(postChannelObj.slug)}</button><span aria-hidden="true" style="opacity:0.45;">·</span>` : ''}
              <span>${(!isAiNewsCard && post.authorUsername) ? '@' : ''}${esc(authorName)}</span>
              ${canFollowAuthor ? `<button type="button" class="btn-inline-follow ${isFollowingAuthor ? 'following' : ''}" onclick="toggleFollowUser('${esc(authorLowerKey)}', event)">${isFollowingAuthor ? 'Following' : 'Follow'}</button>` : ''}
              ${isAiNewsCard
                ? `<span class="ai-summary-badge">✨ Editorial Summary</span>`
                : (postAuthorIsDev
                    ? `<span class="dev-badge">⚡ Developer</span>`
                    : (authorBadgesInlineHTML || (post.authorUsername ? `<span class="verified-user-dot">USER</span>` : '')))}
              ${authorKarmaInlineHTML}
              ${readTimePillHTML}
              ${phoneSavedBadgeHTML}
              ${folderSelectHTML}
            </div>
            <div class="card-time">${isAiNewsCard && formattedFullDate ? `📅 ${esc(formattedFullDate)} (${esc(timeAgo)})` : `🕐 ${timeAgo}`}${post.editedAt ? ' · <em>edited</em>' : ''}${isAiNewsCard && post.sourceName ? ` · <strong>${esc(post.sourceName)}</strong>` : ''}</div>
          </div>
        </div>
        <div class="card-top-right">
          <span class="card-tag tag-${esc(displayCategory)}">${TAG_LABELS[displayCategory] || 'General'}</span>
          <button
            type="button"
            class="btn-star-flow ${isStarred ? 'starred' : ''}"
            id="star-btn-${post.id}"
            onclick="toggleStarPost('${post.id}')"
            title="${isStarred ? 'Saved on phone storage (Tap to unstar)' : 'Star & save to phone storage'}"
            aria-label="${isStarred ? 'Unstar this flow' : 'Star this flow'}"
          >${isStarred ? '★' : '☆'}</button>
          ${!isAiNewsCard ? `<div class="card-more-wrap">
            <button
              type="button"
              class="btn-card-more"
              onclick="toggleCardMoreMenu('${post.id}', event)"
              title="More options"
              aria-label="More options"
            >⋮</button>
            <div class="card-more-dropdown" id="card-more-menu-${post.id}" onclick="event.stopPropagation()">
              <div class="card-more-header">Report Flow (${reportCount}/3)</div>
              <button type="button" class="card-more-item report-opt" onclick="submitFlowReport('${post.id}', 'Spam or misleading')">
                <span>🚩 Spam or misleading</span>
              </button>
              <button type="button" class="card-more-item report-opt" onclick="submitFlowReport('${post.id}', 'Harassment or hate speech')">
                <span>🚩 Harassment or hate</span>
              </button>
              <button type="button" class="card-more-item report-opt" onclick="submitFlowReport('${post.id}', 'Inappropriate content')">
                <span>🚩 Inappropriate content</span>
              </button>
            </div>
          </div>` : ''}
        </div>
      </div>

      ${post.title ? `<div class="card-title">${esc(post.title)}</div>` : ''}
      ${newsHeroBannerHTML}
      ${bodySectionHTML}
      ${mediaHTML}
      ${pollHTML}
      ${linkHTML}

      <div class="card-footer">
        <div class="card-interactions">
          <div class="reddit-vote-cluster" role="group" aria-label="Vote on post">
            <button type="button" class="btn-vote-dir ${voteState.userVote === 1 ? 'up-active' : ''}" id="vote-up-${post.id}" onclick="togglePostVote('${post.id}', 1, event)" title="Upvote" aria-label="Upvote">▲</button>
            <span class="vote-net-count ${voteState.userVote === 1 ? 'up-active' : (voteState.userVote === -1 ? 'down-active' : '')}" id="vote-score-${post.id}">${voteState.score}</span>
            <button type="button" class="btn-vote-dir ${voteState.userVote === -1 ? 'down-active' : ''}" id="vote-down-${post.id}" onclick="togglePostVote('${post.id}', -1, event)" title="Downvote" aria-label="Downvote">▼</button>
          </div>
          <button class="btn-small btn-like ${isLiked ? 'liked' : ''}" id="like-btn-${post.id}" onclick="toggleLike('${post.id}')" title="Like (or double-tap card)">
            <span class="like-heart-icon">${isLiked ? '♥' : '♡'}</span>
            <span>${likes.length > 0 ? likes.length : 'Like'}</span>
          </button>
          <button class="btn-small" id="reply-count-btn-${post.id}" onclick="toggleCommentsSection('${post.id}')" title="Reply (or triple-tap card)">
            <span>💬</span>
            <span>${comments.length > 0 ? `${comments.length} Repl${comments.length !== 1 ? 'ies' : 'y'}` : 'Reply'}</span>
          </button>
          <button class="btn-small btn-share-flow" id="share-btn-${post.id}" onclick="shareFlowPost('${post.id}', event)" title="Share this flow snapshot & link">
            <span>↗</span>
            <span>Share</span>
          </button>
        </div>

        <div class="card-actions">
          <span class="gesture-tap-hint" title="Double-tap anywhere on a card or reply to Like · Triple-tap to Reply">2×Tap ♥ · 3×Tap 💬</span>
          ${hasExpandable ? `<button class="btn-small btn-expand" id="expand-btn-${post.id}" onclick="toggleExpand('${post.id}', this)">${isExpanded ? 'View less' : 'View more'}</button>` : ''}
          ${canModPostChannel ? `<button type="button" class="btn-small" onclick="toggleChannelPinPost('${esc(postChannelObj.slug)}', '${esc(post.id)}', event)">📌 ${isPinnedInChannel ? 'Unpin Ch.' : 'Pin in Ch.'}</button>` : ''}
          ${viewerIsDev ? `<button class="btn-small btn-pin-dev ${pinned ? 'pinned' : ''}" onclick="togglePinPost('${post.id}')">📌 ${pinned ? 'Unpin' : 'Pin'}</button>` : ''}
          ${canEdit ? `<button class="btn-small btn-edit-own" onclick="openEditFlowModal('${post.id}')">✎ Edit</button>` : ''}
          ${canDelete ? `<button type="button" class="btn-small btn-delete-own" onclick="deletePost('${esc(post.id)}')">${isConfirmingDelete ? 'Confirm Delete?' : 'Delete'}</button>` : ''}
        </div>
      </div>

      ${attachmentCornerHTML}

      <div class="comments-section ${isCommentsOpen ? 'open' : ''}" id="comments-sec-${post.id}">
        <div id="comments-list-wrap-${post.id}">${renderCommentsListHTML(post)}</div>
        <div class="replying-to-banner ${activeReplyTarget ? 'active' : ''}" id="replying-banner-${post.id}">
          <span id="replying-banner-text-${post.id}">${activeReplyTarget ? `↩ Replying to @${esc(activeReplyTarget.author)}` : ''}</span>
          <button type="button" class="btn-cancel-reply-target" onclick="clearReplyToComment('${post.id}')" title="Cancel nested reply">✕</button>
        </div>
        <div class="comment-form">
          <input
            type="text"
            class="comment-input"
            id="comment-input-${post.id}"
            placeholder="${commentPlaceholder}"
            maxlength="600"
            onkeydown="if(event.key==='Enter'){event.preventDefault();submitComment('${post.id}');}"
          />
          <button type="button" class="btn-comment-submit" onclick="submitComment('${post.id}')">Reply</button>
        </div>
      </div>
    `;
    cardDomCache.set(post.id, { sig: cardSig, el: div });
    return div;
  }

  // ── UNIFIED DOUBLE-TAP TO LIKE & TRIPLE-TAP TO REPLY GESTURE ENGINE ─────────
  function spawnTapHeartBurst(clientX, clientY, isReplyBurst = false) {
    const el = document.createElement('div');
    el.className = 'dbltap-heart-burst';
    el.textContent = isReplyBurst ? '💬' : '♥';
    el.style.left = `${clientX || window.innerWidth / 2}px`;
    el.style.top = `${clientY || window.innerHeight / 2}px`;
    document.body.appendChild(el);
    setTimeout(() => {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 760);
  }

  (function initMultiTapCardAndCommentGestures() {
    let tapCount = 0;
    let tapTimer = null;
    let lastTapTargetKey = '';
    let lastTapX = 0;
    let lastTapY = 0;

    document.addEventListener('click', function (e) {
      const feedEl = document.getElementById('feed');
      if (!feedEl || !feedEl.contains(e.target)) return;

      // Ignore taps directly on interactive buttons, links, inputs, or profile triggers
      if (e.target.closest('button, a, input, textarea, select, .clickable-profile, .news-hero-banner-wrap, .card-media')) {
        return;
      }

      const commentEl = e.target.closest('.comment-item[data-comment-id]');
      const cardEl = e.target.closest('.card');
      if (!commentEl && !cardEl) return;

      const postId = commentEl
        ? commentEl.getAttribute('data-post-id')
        : (cardEl.getAttribute('data-post-id') || (cardEl.id || '').replace(/^card-/, ''));
      if (!postId) return;

      const commentId = commentEl ? commentEl.getAttribute('data-comment-id') : null;
      const commentAuthor = commentEl ? (commentEl.getAttribute('data-comment-author') || 'Anonymous') : null;
      const targetKey = commentId ? `comment:${postId}:${commentId}` : `card:${postId}`;

      const nowX = e.clientX || (window.innerWidth / 2);
      const nowY = e.clientY || (window.innerHeight / 2);

      if (targetKey !== lastTapTargetKey || Math.hypot(nowX - lastTapX, nowY - lastTapY) > 64) {
        tapCount = 0;
        if (tapTimer) {
          clearTimeout(tapTimer);
          tapTimer = null;
        }
      }

      lastTapTargetKey = targetKey;
      lastTapX = nowX;
      lastTapY = nowY;
      tapCount += 1;

      if (tapCount === 1) {
        tapTimer = setTimeout(() => {
          tapCount = 0;
          tapTimer = null;
        }, 280);
      } else if (tapCount === 2) {
        if (tapTimer) clearTimeout(tapTimer);
        tapTimer = setTimeout(() => {
          tapCount = 0;
          tapTimer = null;
          if (typeof window.triggerHapticFeedback === 'function') {
            window.triggerHapticFeedback('like');
          }
          spawnTapHeartBurst(lastTapX, lastTapY, false);
          if (commentId) {
            window.toggleCommentLike(commentId, postId);
          } else {
            window.toggleLike(postId);
          }
        }, 245);
      } else if (tapCount >= 3) {
        if (tapTimer) {
          clearTimeout(tapTimer);
          tapTimer = null;
        }
        tapCount = 0;
        if (typeof window.triggerHapticFeedback === 'function') {
          window.triggerHapticFeedback('tab');
        }
        spawnTapHeartBurst(lastTapX, lastTapY, true);
        if (commentId) {
          window.startReplyToComment(postId, commentId, commentAuthor);
          showToast(`↩ Replying to @${commentAuthor}`);
        } else {
          window.startReplyToComment(postId, null, null);
          showToast('💬 Reply box opened');
        }
      }
    }, { passive: true });
  })();

  window.toggleExpand = function(id, btn) {
    const isNowExpanded = !expandedFlowsSet.has(id);
    if (isNowExpanded) {
      expandedFlowsSet.add(id);
    } else {
      expandedFlowsSet.delete(id);
    }
    cardDomCache.delete(id);

    const bodyEl = document.getElementById('body-' + id);
    const mediaEl = document.getElementById('media-' + id);
    const expandBtn = document.getElementById('expand-btn-' + id);
    const aiReadMoreBtn = document.getElementById('ai-readmore-btn-' + id);
    const cornerBadge = document.getElementById('attach-corner-' + id);

    const post = findPostAnywhere(id);
    if (isNowExpanded && post) {
      recordUserNewsInteraction(post, 'read');
    }
    const isAiNewsCard = Boolean(post && (post.isAiNews || post.summarizedByAi || post.docType === 'ai_news'));
    const displayBody = post ? (post.hasEmptyBody ? '' : (isAiNewsCard ? cleanRoboticNewsBodyClient(post.body || '') : (post.body || ''))) : '';

    if (isAiNewsCard && bodyEl) {
      const aiSplit = splitAiNewsIntroAndFull(displayBody);
      bodyEl.textContent = isNowExpanded ? aiSplit.full : aiSplit.intro;
      if (aiReadMoreBtn) {
        aiReadMoreBtn.innerHTML = `<span>${isNowExpanded ? 'Show concise view ↑' : 'Read complete analysis ↓'}</span>`;
      }
      return;
    }

    const isLong = displayBody.length > 400;
    if (bodyEl && isLong) {
      bodyEl.classList.toggle('collapsed', !isNowExpanded);
    }
    if (mediaEl) {
      mediaEl.classList.toggle('collapsed', !isNowExpanded);
    }
    if (expandBtn) {
      expandBtn.textContent = isNowExpanded ? 'View less' : 'View more';
    }
    if (cornerBadge) {
      cornerBadge.title = `Click to ${isNowExpanded ? 'hide' : 'view'} attachment`;
    }
  };

  // ── CARD SHARE, SNAPSHOT MODAL & NATIVE ANDROID SHARE CHOOSER ────────────────
  function roundRect(ctx, x, y, width, height, radius) {
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function wrapCanvasText(ctx, text, maxWidth) {
    const words = String(text || '').split(/\s+/);
    const lines = [];
    let currentLine = '';

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const testLine = currentLine ? (currentLine + ' ' + word) : word;
      const testWidth = ctx.measureText(testLine).width;
      if (testWidth > maxWidth && currentLine) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
    return lines;
  }

  function loadSingleCanvasImage(src, timeoutMs = 4500) {
    return new Promise((resolve) => {
      if (!src || typeof Image === 'undefined') {
        resolve(null);
        return;
      }
      const img = new Image();
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (!src.startsWith('data:')) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          try {
            const testC = document.createElement('canvas');
            testC.width = 2;
            testC.height = 2;
            const testCtx = testC.getContext('2d');
            testCtx.drawImage(img, 0, 0, 2, 2);
            testC.toDataURL('image/png');
            finish(img);
          } catch (taintErr) {
            finish(null);
          }
        } else {
          finish(null);
        }
      };
      img.onerror = () => finish(null);
      img.src = src;
    });
  }

  async function loadCanvasSafeImage(candidateUrls) {
    const apiOrigin = typeof getApiBaseOrigin === 'function' ? getApiBaseOrigin() : '';
    const expandedUrls = [];
    for (const raw of candidateUrls) {
      const u = String(raw || '').trim();
      if (!u) continue;
      if (u.startsWith('data:') || u.startsWith('/') || (typeof location !== 'undefined' && u.startsWith(location.origin))) {
        expandedUrls.push(u);
      } else if (/^https?:\/\//i.test(u)) {
        expandedUrls.push(`${apiOrigin}/api/image-proxy?url=${encodeURIComponent(u)}`);
        expandedUrls.push(u);
      }
    }
    for (const candidate of expandedUrls) {
      const loaded = await loadSingleCanvasImage(candidate, 4200);
      if (loaded) return loaded;
    }
    return null;
  }

  function drawCanvasImageCover(ctx, img, x, y, w, h) {
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    const imgRatio = img.naturalWidth / img.naturalHeight;
    const boxRatio = w / h;
    let sx = 0;
    let sy = 0;
    let sw = img.naturalWidth;
    let sh = img.naturalHeight;
    if (imgRatio > boxRatio) {
      sw = img.naturalHeight * boxRatio;
      sx = (img.naturalWidth - sw) * 0.5;
    } else {
      sh = img.naturalWidth / boxRatio;
      sy = (img.naturalHeight - sh) * 0.35;
    }
    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  }

  function wrapCanvasParagraphs(ctx, text, maxWidth, maxLines = 14) {
    const rawParas = String(text || '')
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const items = [];
    let totalLines = 0;
    for (let pIdx = 0; pIdx < rawParas.length; pIdx++) {
      const pLines = wrapCanvasText(ctx, rawParas[pIdx], maxWidth);
      for (let lIdx = 0; lIdx < pLines.length; lIdx++) {
        if (totalLines >= maxLines) {
          if (items.length > 0) {
            const last = items[items.length - 1];
            if (!last.text.endsWith('…')) {
              last.text = last.text.replace(/[.,;:\s]+$/, '') + '…';
            }
          }
          return items;
        }
        items.push({
          text: pLines[lIdx],
          isParagraphEnd: lIdx === pLines.length - 1 && pIdx < rawParas.length - 1
        });
        totalLines++;
      }
    }
    return items;
  }

  function truncateCanvasSingleLine(ctx, text, maxWidth) {
    const str = String(text || '').trim();
    if (!str) return '';
    if (ctx.measureText(str).width <= maxWidth) return str;
    let cut = str;
    while (cut.length > 4 && ctx.measureText(cut + '…').width > maxWidth) {
      cut = cut.slice(0, -2);
    }
    return cut.trimEnd() + '…';
  }

  async function generateFlowSnapshotCanvas(post, shareUrl) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const width = 1200;

    const pad = 52;
    const cardW = width - pad * 2;
    const innerPad = 48;
    const contentW = cardW - innerPad * 2;

    const isDark = document.body.classList.contains('dark-mode');
    const isAiNews = Boolean(post.isAiNews || post.summarizedByAi || post.docType === 'ai_news');
    const isDev = !isAiNews && isDeveloperUser(post.authorUsername || post.alias);
    const effectiveCategory = getEffectivePostCategory(post);
    const displayCategory = isAiNews
      ? 'news'
      : ((effectiveCategory === 'updates' && isDev) ? 'updates' : (post.tag || 'other'));
    const isNewsCard = isAiNews || displayCategory === 'news';
    const hasRegularImage = Boolean(!isNewsCard && post.imageUrl);
    const showBannerImage = isNewsCard || hasRegularImage;

    // Resolve the exact image shown on the card in the website flow
    let liveDomImgUrl = '';
    if (typeof document !== 'undefined') {
      const domCard = document.getElementById(`card-${post.id}`);
      if (domCard) {
        const domImg = domCard.querySelector('.news-hero-banner-img, .card-media img');
        if (domImg) {
          liveDomImgUrl = domImg.currentSrc || domImg.getAttribute('src') || '';
        }
      }
    }

    const bInfo = isNewsCard ? resolveNewsBannerInfo(post) : null;
    const candidateBannerUrls = isNewsCard
      ? [liveDomImgUrl, bInfo.bannerUrl, post.imageUrl, bInfo.fallbackUrl, bInfo.svgFallbackUrl]
      : (hasRegularImage ? [liveDomImgUrl, post.imageUrl] : []);

    const liveAvatar = (post.authorUsername && usersDirectory[post.authorUsername]?.avatar) || post.authorAvatar || '';
    const avatarCandidateUrls = isAiNews
      ? ['/pwa-192x192.png', '/icon.svg']
      : (liveAvatar ? [liveAvatar] : []);

    const [loadedBannerImg, loadedAvatarImg] = await Promise.all([
      showBannerImage ? loadCanvasSafeImage(candidateBannerUrls) : Promise.resolve(null),
      avatarCandidateUrls.length > 0 ? loadCanvasSafeImage(avatarCandidateUrls) : Promise.resolve(null)
    ]);

    // Pre-calculate wrapped title & body paragraphs matching website card typography
    ctx.font = 'bold 42px "Newsreader", Georgia, serif';
    const titleLines = post.title ? wrapCanvasText(ctx, post.title, contentW) : [];

    const rawBody = post.hasEmptyBody ? '' : (isAiNews ? cleanRoboticNewsBodyClient(post.body || '') : (post.body || ''));
    const aiSplit = isAiNews ? splitAiNewsIntroAndFull(rawBody) : null;
    const bodyTextToRender = isAiNews ? (aiSplit ? aiSplit.full : rawBody) : rawBody;
    const bodyMaxWidth = isAiNews ? (contentW - 60) : contentW;
    ctx.font = '26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    const bodyParaLines = bodyTextToRender ? wrapCanvasParagraphs(ctx, bodyTextToRender, bodyMaxWidth, 13) : [];
    const extraParaGaps = bodyParaLines.filter((l) => l.isParagraphEnd).length;

    const bannerH = showBannerImage ? 440 : 0;
    const bodyLineH = 42;
    const paraGapH = 18;
    const aiSummaryInnerH = bodyParaLines.length > 0
      ? (bodyParaLines.length * bodyLineH + extraParaGaps * paraGapH + (isAiNews ? 56 : 0))
      : 0;

    // Calculate dynamic card & canvas height
    let contentH = pad;
    contentH += 44; // Card top padding
    contentH += 88; // Author top bar
    if (titleLines.length > 0) {
      contentH += titleLines.length * 54 + 20;
    }
    if (showBannerImage) {
      contentH += bannerH + 28;
    }
    if (bodyParaLines.length > 0) {
      contentH += aiSummaryInnerH + 28;
    }
    if (post.linkUrl) {
      contentH += 94 + 24;
    }
    contentH += 98; // Card footer interactions & watermark
    contentH += 40; // Card bottom padding
    contentH += pad;

    const height = Math.max(760, contentH);
    canvas.width = width;
    canvas.height = height;

    const bgOuter = isDark ? '#12100e' : '#f5efe6';
    const bgCard = isDark ? '#1c1915' : '#ffffff';
    const textInk = isDark ? '#f5f0e8' : '#1a1209';
    const textMuted = isDark ? '#a89e90' : '#6b6357';
    const cardBorder = isDark ? '#38322a' : '#ded6c7';
    const accentColor = '#c84b2f';
    const aiGreen = isDark ? '#2fb375' : '#198754';

    // 1. Outer Paper Flow canvas background
    ctx.fillStyle = bgOuter;
    ctx.fillRect(0, 0, width, height);

    // 2. Main Flow Card with Squircle radius & elevation
    const cardX = pad;
    const cardY = pad;
    const cardH = height - pad * 2;
    const r = 36;

    ctx.save();
    ctx.shadowColor = isDark ? 'rgba(0,0,0,0.55)' : 'rgba(26,18,9,0.15)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetX = 4;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = bgCard;
    roundRect(ctx, cardX, cardY, cardW, cardH, r);
    ctx.fill();
    ctx.restore();

    // If AI News card, draw the signature emerald left border accent (.card.card-ai-news)
    if (isAiNews) {
      ctx.save();
      roundRect(ctx, cardX, cardY, cardW, cardH, r);
      ctx.clip();
      ctx.fillStyle = aiGreen;
      ctx.fillRect(cardX, cardY, 8, cardH);
      ctx.restore();
    }

    ctx.strokeStyle = cardBorder;
    ctx.lineWidth = 2.5;
    roundRect(ctx, cardX, cardY, cardW, cardH, r);
    ctx.stroke();

    let curY = cardY + 42;
    const leftX = cardX + innerPad;
    const rightX = cardX + cardW - innerPad;

    // 3. Card Top Bar (.card-top-bar): Circular Avatar + Author + Badges + Category Pill + Star
    const rawAlias = post.alias || '';
    const authorName = isAiNews
      ? ((rawAlias && rawAlias !== 'Paper Flow AI Desk') ? rawAlias : 'Paper Flow AI News')
      : ((!isAiNews && post.authorUsername ? `@${post.authorUsername}` : '') || rawAlias || 'Anonymous');

    const avRadius = 30;
    const avCenterX = leftX + avRadius;
    const avCenterY = curY + avRadius;

    ctx.save();
    ctx.beginPath();
    ctx.arc(avCenterX, avCenterY, avRadius, 0, Math.PI * 2);
    ctx.closePath();
    ctx.fillStyle = isAiNews ? '#1a1209' : (isDev ? '#7c3aed' : '#2c251e');
    ctx.fill();
    if (loadedAvatarImg) {
      ctx.clip();
      drawCanvasImageCover(ctx, loadedAvatarImg, avCenterX - avRadius, avCenterY - avRadius, avRadius * 2, avRadius * 2);
    } else {
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 26px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const initialChar = String(authorName || 'P').replace(/^@/, '').charAt(0).toUpperCase() || 'P';
      ctx.fillText(initialChar, avCenterX, avCenterY);
    }
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(avCenterX, avCenterY, avRadius, 0, Math.PI * 2);
    ctx.strokeStyle = isAiNews ? accentColor : (isDev ? '#7c3aed' : cardBorder);
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();

    // Right side of Top Bar: Star icon + Category Tag Pill (.card-tag)
    const isStarred = typeof isPostStarredByCurrentUser === 'function' && isPostStarredByCurrentUser(post.id);
    ctx.save();
    ctx.font = '32px sans-serif';
    ctx.fillStyle = isStarred ? '#f59e0b' : textMuted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(isStarred ? '★' : '☆', rightX, curY + 24);
    ctx.restore();

    const tagLabelText = (TAG_LABELS && TAG_LABELS[displayCategory]) ? TAG_LABELS[displayCategory] : (isNewsCard ? '📰 News' : 'General');
    ctx.font = 'bold 19px "SF Mono", Menlo, Consolas, monospace';
    const tagPillW = ctx.measureText(tagLabelText).width + 32;
    const tagPillH = 38;
    const tagPillX = rightX - 44 - tagPillW;
    const tagPillY = curY + 5;
    ctx.fillStyle = isNewsCard
      ? (isDark ? 'rgba(13, 110, 253, 0.2)' : '#e7f1ff')
      : (isDev ? 'rgba(124, 58, 237, 0.16)' : (isDark ? '#2a241d' : '#f3ede2'));
    roundRect(ctx, tagPillX, tagPillY, tagPillW, tagPillH, 16);
    ctx.fill();
    ctx.strokeStyle = isNewsCard ? (isDark ? 'rgba(96, 165, 250, 0.4)' : '#b6d4fe') : cardBorder;
    ctx.lineWidth = 1.5;
    roundRect(ctx, tagPillX, tagPillY, tagPillW, tagPillH, 16);
    ctx.stroke();
    ctx.fillStyle = isNewsCard ? (isDark ? '#93c5fd' : '#0a58ca') : (isDev ? '#7c3aed' : textInk);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(tagLabelText, tagPillX + 16, tagPillY + tagPillH / 2 + 1);

    // Author Name & Badge (.card-author-name)
    const authorTextX = leftX + avRadius * 2 + 18;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.font = 'bold 27px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = textInk;
    const maxAuthorW = Math.max(180, tagPillX - authorTextX - 210);
    const drawnAuthor = truncateCanvasSingleLine(ctx, authorName, maxAuthorW);
    ctx.fillText(drawnAuthor, authorTextX, curY + 26);

    const badgeStartX = authorTextX + ctx.measureText(drawnAuthor).width + 14;
    if (isAiNews) {
      const badgeLabel = '✨ Editorial Summary';
      ctx.font = 'bold 16px "SF Mono", Menlo, Consolas, monospace';
      const bw = ctx.measureText(badgeLabel).width + 24;
      ctx.fillStyle = isDark ? '#0a3622' : '#d1f7e0';
      roundRect(ctx, badgeStartX, curY + 4, bw, 28, 12);
      ctx.fill();
      ctx.strokeStyle = aiGreen;
      ctx.lineWidth = 1.5;
      roundRect(ctx, badgeStartX, curY + 4, bw, 28, 12);
      ctx.stroke();
      ctx.fillStyle = isDark ? '#d1f7e0' : '#0f5132';
      ctx.fillText(badgeLabel, badgeStartX + 12, curY + 23);
    } else if (isDev) {
      const badgeLabel = '⚡ Developer';
      ctx.font = 'bold 16px "SF Mono", Menlo, Consolas, monospace';
      const bw = ctx.measureText(badgeLabel).width + 24;
      ctx.fillStyle = '#7c3aed';
      roundRect(ctx, badgeStartX, curY + 4, bw, 28, 12);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(badgeLabel, badgeStartX + 12, curY + 23);
    }

    // Timestamp & Source Line (.card-time)
    const postMs = getPostTimestampMs(post);
    const rawTs = postMs ? new Date(postMs) : null;
    const timeAgo = rawTs ? formatTime(rawTs) : 'just now';
    const formattedFullDate = postMs ? formatNewsFullDate(postMs) : '';
    const timeLine = isAiNews && formattedFullDate
      ? `📅 ${formattedFullDate} (${timeAgo})${post.sourceName ? ` · ${post.sourceName}` : ''}`
      : `🕐 ${timeAgo}${post.editedAt ? ' · edited' : ''}${post.sourceName ? ` · ${post.sourceName}` : ''}`;
    ctx.font = '19px "SF Mono", Menlo, Consolas, monospace';
    ctx.fillStyle = textMuted;
    ctx.fillText(truncateCanvasSingleLine(ctx, timeLine, contentW - 90), authorTextX, curY + 54);

    curY += 86;

    // 4. Card Title (.card-title) — placed directly above the Hero Banner Image just like on the website
    if (titleLines.length > 0) {
      ctx.font = 'bold 42px "Newsreader", Georgia, serif';
      ctx.fillStyle = textInk;
      titleLines.forEach((line) => {
        curY += 46;
        ctx.fillText(line, leftX, curY);
        curY += 8;
      });
      curY += 18;
    }

    // 5. News Hero Banner (.news-hero-banner-wrap) or Flow Attachment Image (.card-media)
    if (showBannerImage) {
      const imgX = leftX;
      const imgY = curY;
      const imgW = contentW;
      const imgH = bannerH;
      const imgRadius = 32;

      ctx.save();
      roundRect(ctx, imgX, imgY, imgW, imgH, imgRadius);
      ctx.clip();

      // Fallback dark warm gradient canvas background
      const bgGrad = ctx.createLinearGradient(imgX, imgY, imgX + imgW, imgY + imgH);
      bgGrad.addColorStop(0, '#1a1209');
      bgGrad.addColorStop(0.5, '#2d1b12');
      bgGrad.addColorStop(1, '#0f172a');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(imgX, imgY, imgW, imgH);

      if (loadedBannerImg) {
        drawCanvasImageCover(ctx, loadedBannerImg, imgX, imgY, imgW, imgH);
      }

      if (isNewsCard) {
        // .news-hero-gradient-overlay
        const overlayGrad = ctx.createLinearGradient(imgX, imgY, imgX, imgY + imgH);
        overlayGrad.addColorStop(0, 'rgba(15, 23, 42, 0.24)');
        overlayGrad.addColorStop(0.45, 'rgba(15, 23, 42, 0.06)');
        overlayGrad.addColorStop(1, 'rgba(15, 23, 42, 0.86)');
        ctx.fillStyle = overlayGrad;
        ctx.fillRect(imgX, imgY, imgW, imgH);

        // Top-left .news-hero-topic-pill
        const topicText = `✦ ${String((bInfo && bInfo.topicLabel) || post.topic || 'Tech & AI').toUpperCase()}`;
        ctx.font = 'bold 18px "SF Mono", Menlo, Consolas, monospace';
        const topicPillW = ctx.measureText(topicText).width + 28;
        const topicPillH = 38;
        const topicPillX = imgX + 22;
        const topicPillY = imgY + 20;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
        roundRect(ctx, topicPillX, topicPillY, topicPillW, topicPillH, 14);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
        ctx.lineWidth = 1.5;
        roundRect(ctx, topicPillX, topicPillY, topicPillW, topicPillH, 14);
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(topicText, topicPillX + 14, topicPillY + topicPillH / 2 + 1);

        // Top-right .news-spicy-pill
        const rightBadgeText = '📖 Full Briefing · Verified';
        ctx.font = '600 17px "SF Mono", Menlo, Consolas, monospace';
        const rightBadgeW = ctx.measureText(rightBadgeText).width + 26;
        const rightBadgeX = imgX + imgW - 22 - rightBadgeW;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        roundRect(ctx, rightBadgeX, topicPillY, rightBadgeW, topicPillH, 14);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
        ctx.lineWidth = 1.5;
        roundRect(ctx, rightBadgeX, topicPillY, rightBadgeW, topicPillH, 14);
        ctx.stroke();
        ctx.fillStyle = '#e2e8f0';
        ctx.fillText(rightBadgeText, rightBadgeX + 13, topicPillY + topicPillH / 2 + 1);

        // Bottom caption (.news-hero-caption-bottom)
        const sourceLabel = post.sourceName || (post.linkUrl ? formatHostname(post.linkUrl) : 'Verified Source');
        ctx.font = '19px "SF Mono", Menlo, Consolas, monospace';
        ctx.fillStyle = 'rgba(248, 250, 252, 0.95)';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(`📰 ${sourceLabel}`, imgX + 24, imgY + imgH - 22);

        ctx.textAlign = 'right';
        ctx.fillText('Tap to expand ⤢', imgX + imgW - 24, imgY + imgH - 22);
        ctx.textAlign = 'left';
      }
      ctx.restore();

      // Banner border matching .news-hero-banner-wrap
      ctx.strokeStyle = isDark ? '#4a4238' : '#1a1209';
      ctx.lineWidth = 2;
      roundRect(ctx, imgX, imgY, imgW, imgH, imgRadius);
      ctx.stroke();

      curY += imgH + 28;
    }

    // 6. Body / AI Summary Box (.ai-summary-box or .card-body)
    if (bodyParaLines.length > 0) {
      if (isAiNews) {
        const boxX = leftX;
        const boxY = curY;
        const boxW = contentW;
        const boxH = aiSummaryInnerH;
        const boxR = 22;

        ctx.save();
        ctx.fillStyle = isDark ? '#231f1b' : '#f8f3ea';
        roundRect(ctx, boxX, boxY, boxW, boxH, boxR);
        ctx.fill();

        // Left emerald accent bar inside .ai-summary-box
        roundRect(ctx, boxX, boxY, boxW, boxH, boxR);
        ctx.clip();
        ctx.fillStyle = aiGreen;
        ctx.fillRect(boxX, boxY, 6, boxH);
        ctx.restore();

        ctx.save();
        ctx.setLineDash([7, 5]);
        ctx.strokeStyle = cardBorder;
        ctx.lineWidth = 1.5;
        roundRect(ctx, boxX, boxY, boxW, boxH, boxR);
        ctx.stroke();
        ctx.restore();

        let textY = boxY + 42;
        ctx.font = '26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isDark ? '#e7dfd3' : '#25201b';
        bodyParaLines.forEach((item) => {
          ctx.fillText(item.text, boxX + 30, textY);
          textY += bodyLineH;
          if (item.isParagraphEnd) {
            textY += paraGapH;
          }
        });

        curY += boxH + 26;
      } else {
        ctx.font = '26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = isDark ? '#e7dfd3' : '#25201b';
        bodyParaLines.forEach((item) => {
          curY += bodyLineH;
          ctx.fillText(item.text, leftX, curY);
          if (item.isParagraphEnd) {
            curY += paraGapH;
          }
        });
        curY += 26;
      }
    }

    // 7. Reference Link Attachment Bar (.card-link-attachment)
    if (post.linkUrl) {
      const linkBoxX = leftX;
      const linkBoxY = curY;
      const linkBoxW = contentW;
      const linkBoxH = 92;

      ctx.fillStyle = isDark ? '#25211b' : '#f5efe4';
      roundRect(ctx, linkBoxX, linkBoxY, linkBoxW, linkBoxH, 20);
      ctx.fill();
      ctx.strokeStyle = cardBorder;
      ctx.lineWidth = 1.5;
      roundRect(ctx, linkBoxX, linkBoxY, linkBoxW, linkBoxH, 20);
      ctx.stroke();

      const sourcePrefix = post.sourceName ? `${post.sourceName} — ` : '';
      const rawLinkTitle = isAiNews
        ? `Reference Link: ${sourcePrefix}${post.linkTitle || post.title || post.linkUrl}`
        : (post.linkTitle || post.linkUrl);

      ctx.font = 'bold 21px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillStyle = textInk;
      const maxLinkTitleW = linkBoxW - 180;
      ctx.fillText(
        '🔗 ' + truncateCanvasSingleLine(ctx, rawLinkTitle, maxLinkTitleW),
        linkBoxX + 24,
        linkBoxY + 38
      );

      ctx.font = '18px "SF Mono", Menlo, Consolas, monospace';
      ctx.fillStyle = textMuted;
      ctx.fillText(formatHostname(post.linkUrl), linkBoxX + 28, linkBoxY + 68);

      const arrowLabel = isAiNews ? 'Ref ↗' : 'Open ↗';
      ctx.font = 'bold 20px "SF Mono", Menlo, Consolas, monospace';
      ctx.fillStyle = accentColor;
      ctx.textAlign = 'right';
      ctx.fillText(arrowLabel, linkBoxX + linkBoxW - 24, linkBoxY + 52);
      ctx.textAlign = 'left';

      curY += linkBoxH + 24;
    }

    // 8. Card Footer (.card-footer): Circular/Pill Like, Reply, Share buttons + Paper Flow signature
    const footerDividerY = cardY + cardH - 96;
    ctx.strokeStyle = cardBorder;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(leftX, footerDividerY);
    ctx.lineTo(rightX, footerDividerY);
    ctx.stroke();

    const likes = getPostLikesList(post);
    const comments = getPostCommentsList(post);
    const isLiked = likes.includes(getCurrentActorKey());
    const btnY = footerDividerY + 22;
    const btnH = 48;
    let btnCursorX = leftX;

    const footerButtons = [
      {
        label: `${isLiked ? '♥' : '♡'} ${likes.length > 0 ? likes.length : 'Like'}`,
        active: isLiked
      },
      {
        label: `💬 ${comments.length > 0 ? `${comments.length} Repl${comments.length !== 1 ? 'ies' : 'y'}` : 'Reply'}`,
        active: false
      },
      {
        label: '↗ Share',
        active: false
      }
    ];

    ctx.font = 'bold 20px "SF Mono", Menlo, Consolas, monospace';
    footerButtons.forEach((btn) => {
      const bw = ctx.measureText(btn.label).width + 38;
      ctx.fillStyle = btn.active ? 'rgba(200, 75, 47, 0.14)' : (isDark ? '#26221c' : '#f4eee4');
      roundRect(ctx, btnCursorX, btnY, bw, btnH, 24);
      ctx.fill();
      ctx.strokeStyle = btn.active ? accentColor : cardBorder;
      ctx.lineWidth = 1.5;
      roundRect(ctx, btnCursorX, btnY, bw, btnH, 24);
      ctx.stroke();
      ctx.fillStyle = btn.active ? accentColor : textInk;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(btn.label, btnCursorX + 19, btnY + btnH / 2 + 1);
      btnCursorX += bw + 14;
    });

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 21px "SF Mono", Menlo, Consolas, monospace';
    ctx.fillStyle = accentColor;
    ctx.fillText('PAPER FLOW · paperflow.hs.vc', rightX, btnY + btnH / 2 + 1);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    return new Promise((resolve) => {
      canvas.toBlob((blob) => {
        resolve({ blob, canvas });
      }, 'image/png');
    });
  }

  activeShareSnapshotState = null;

  window.closeShareFlowModal = function (event) {
    if (event && event.target && event.target.id && event.target.id !== 'shareFlowModalBackdrop') return;
    closeModalWithMotion('shareFlowModalBackdrop');
  };

  window.downloadCurrentShareSnapshot = function () {
    if (!activeShareSnapshotState || !activeShareSnapshotState.blob) return;
    const tempA = document.createElement('a');
    tempA.href = URL.createObjectURL(activeShareSnapshotState.blob);
    tempA.download = activeShareSnapshotState.fileName || 'paperflow-snapshot.png';
    document.body.appendChild(tempA);
    tempA.click();
    setTimeout(() => {
      try {
        document.body.removeChild(tempA);
      } catch (e) {}
    }, 3000);
    showToast('📸 Flow snapshot PNG saved to your device!');
  };

  window.copyCurrentShareLink = async function () {
    if (!activeShareSnapshotState) return;
    const textToCopy = `${activeShareSnapshotState.shareText} ${activeShareSnapshotState.shareUrl}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(textToCopy);
        showToast('🔗 Flow link & summary copied!');
        return;
      }
    } catch (e) {}
    const input = document.getElementById('shareModalLinkInput');
    if (input) {
      input.select();
      document.execCommand('copy');
      showToast('🔗 Flow link copied!');
    }
  };

  window.triggerNativeShareFromModal = async function () {
    if (!activeShareSnapshotState) return;
    const { title, shareText, shareUrl, shareFile, dataUrl, base64Data, hostedSnapshotUrl } = activeShareSnapshotState;
    const fullShareText = `${shareText}\n\n🔗 ${shareUrl}`;

    // 1. Native Android APK Bridge — shares actual Flow Snapshot Image via MediaStore EXTRA_STREAM + website link
    if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
      try {
        const rawBase64 = base64Data || (dataUrl && dataUrl.includes(',') ? dataUrl.split(',')[1] : '');
        if (rawBase64) {
          window.PaperFlowAndroid.showNotification('IMAGE_SHARE', rawBase64, fullShareText);
          return;
        }
      } catch (e) {}
    }

    // 2. Web Share API with PNG snapshot file first (supported on modern mobile Chrome / Safari)
    if (navigator.share) {
      if (shareFile && navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        try {
          await navigator.share({
            title,
            text: `${shareText} ${shareUrl}`,
            files: [shareFile]
          });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      try {
        await navigator.share({
          title,
          text: fullShareText,
          url: shareUrl
        });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    // 3. Fallback: Download snapshot PNG & copy link
    window.downloadCurrentShareSnapshot();
    window.copyCurrentShareLink();
  };

  window.shareToExternalApp = function (appName) {
    if (!activeShareSnapshotState) return;
    const { title, shareText, shareUrl, hostedSnapshotUrl } = activeShareSnapshotState;
    const combined = hostedSnapshotUrl
      ? `${shareText}\n📸 Snapshot: ${hostedSnapshotUrl}\n🔗 ${shareUrl}`
      : `${shareText}\n🔗 ${shareUrl}`;

    let targetHref = '';
    if (appName === 'whatsapp') {
      targetHref = `https://api.whatsapp.com/send?text=${encodeURIComponent(combined)}`;
    } else if (appName === 'telegram') {
      targetHref = `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareText + (hostedSnapshotUrl ? '\n📸 Snapshot: ' + hostedSnapshotUrl : ''))}`;
    } else if (appName === 'twitter') {
      targetHref = `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText.slice(0, 200))}&url=${encodeURIComponent(shareUrl)}`;
    }
    if (targetHref) {
      const a = document.createElement('a');
      a.href = targetHref;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  };

  window.shareFlowPost = async function (postId, event) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }

    const post = findPostAnywhere(postId);
    if (!post) {
      showToast('Flow not found.');
      return;
    }

    recordUserNewsInteraction(post, 'share');

    const shareBtn = document.getElementById(`share-btn-${postId}`);
    if (shareBtn) {
      shareBtn.classList.add('sharing');
      shareBtn.innerHTML = '<span>⏳</span><span>Sharing…</span>';
    }

    try {
      const shareUrl = `${LIVE_WEB_ORIGIN}/?post=${encodeURIComponent(post.id)}`;
      const title = post.title ? `${post.title} — Paper Flow` : 'Paper Flow Discussion';
      const rawBody = post.hasEmptyBody ? '' : (post.isAiNews ? cleanRoboticNewsBodyClient(post.body || '') : (post.body || ''));
      const excerpt = rawBody.trim().slice(0, 150);
      const shareText = `${post.title ? '📌 ' + post.title + '\n\n' : ''}${excerpt ? excerpt + (rawBody.length > 150 ? '…' : '') + '\n\n' : ''}Read & discuss on Paper Flow:`;

      // 1. Render high-resolution flow snapshot PNG & JPEG Base64 for native Android image share
      const { blob, canvas } = await generateFlowSnapshotCanvas(post, shareUrl);
      const dataUrl = canvas.toDataURL('image/png');
      const jpegDataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const base64Data = (jpegDataUrl.includes(',') ? jpegDataUrl.split(',')[1] : dataUrl.split(',')[1]) || '';
      const safeFileTitle = (post.title || 'flow').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
      const fileName = `paperflow-${safeFileTitle}-${String(post.id).slice(-8)}.png`;
      const shareFile = new File([blob], fileName, { type: 'image/png' });

      activeShareSnapshotState = {
        post,
        title,
        shareText,
        shareUrl,
        blob,
        dataUrl,
        base64Data,
        fileName,
        shareFile,
        hostedSnapshotUrl: ''
      };

      // 2. Populate & Open the Share Flow Snapshot Modal immediately so the share panel always pops up with snapshot preview
      const previewImg = document.getElementById('shareSnapshotPreviewImg') || document.getElementById('shareModalSnapshotImg');
      const linkInput = document.getElementById('shareModalLinkInput');
      if (previewImg) previewImg.src = dataUrl;
      if (linkInput) linkInput.value = shareUrl;
      openModalWithMotion('shareFlowModalBackdrop');

      // 3. Immediately invoke the phone's native share sheet with the actual Flow Snapshot Image!
      if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function' && base64Data) {
        try {
          window.PaperFlowAndroid.showNotification('IMAGE_SHARE', base64Data, `${shareText}\n\n🔗 ${shareUrl}`);
        } catch (e) {}
      } else if (navigator.share && navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        try {
          await navigator.share({
            title,
            text: `${shareText} ${shareUrl}`,
            files: [shareFile]
          });
        } catch (err) {}
      } else if (navigator.share) {
        try {
          await navigator.share({
            title,
            text: `${shareText}\n\n🔗 ${shareUrl}`,
            url: shareUrl
          });
        } catch (err) {}
      }

      // 4. Upload snapshot in background to get a public snapshot link for WhatsApp/Telegram web links
      const apiOrigin = getApiBaseOrigin();
      try {
        const snapRes = await fetch(`${apiOrigin}/api/share-snapshot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ postId: post.id, dataUrl })
        });
        if (snapRes && snapRes.ok) {
          const snapData = await snapRes.json();
          if (snapData && snapData.snapshotUrl && activeShareSnapshotState) {
            activeShareSnapshotState.hostedSnapshotUrl = snapData.snapshotUrl;
          }
        }
      } catch (e) {}
    } catch (err) {
      console.error('Share error:', err);
      showToast('Share panel opened.');
    } finally {
      if (shareBtn) {
        shareBtn.classList.remove('sharing');
        shareBtn.innerHTML = '<span>↗</span><span>Share</span>';
      }
    }
  };

  lastStatsSig = '';
  function renderStats() {
    const statsBox = document.getElementById('statsBox');
    if (!statsBox) return;
    const total = allPosts.length;
    const tags = {};
    let totalLikes = 0;
    let totalComments = 0;
    const pinnedCount = Object.keys(pinnedPostsMap).length;
    allPosts.forEach(p => {
      const cat = getEffectivePostCategory(p);
      tags[cat] = (tags[cat] || 0) + 1;
      totalLikes += getPostLikesList(p).length;
      totalComments += getPostCommentsList(p).length;
    });
    const topTag = Object.entries(tags).sort((a,b) => b[1]-a[1])[0];
    const statsSig = `${total}:${pinnedCount}:${totalLikes}:${totalComments}:${topTag ? topTag[0] : ''}`;
    if (lastStatsSig === statsSig) return;
    lastStatsSig = statsSig;
    statsBox.innerHTML = `
      <div>📌 Total Flows: <strong>${total}</strong></div>
      <div>📍 Pinned Flows: <strong>${pinnedCount}</strong></div>
      <div>♥ Total Likes: <strong>${totalLikes}</strong></div>
      <div>💬 Total Replies: <strong>${totalComments}</strong></div>
      <div>🔄 Updates: <strong>Real-time</strong></div>
      ${topTag ? `<div>🔥 Top Category: <strong>${TAG_LABELS[topTag[0]] || 'General'}</strong></div>` : ''}
    `;
  }

  // ── HELPERS ─────────────────────────────────────────────────────────────────
  function setStatus(type, text) {
    const dot  = document.getElementById('statusDot');
    const span = document.getElementById('statusText');
    dot.className  = 'status-dot ' + type;
    span.textContent = text;
  }

  function formatTime(date) {
    if (!date || isNaN(date.getTime())) return 'just now';
    const diff = Date.now() - date.getTime();
    const m = Math.floor(diff / 60000);
    const h = Math.floor(diff / 3600000);
    const day = Math.floor(diff / 86400000);
    if (m < 1)   return 'just now';
    if (m < 60)  return `${m}m ago`;
    if (h < 24)  return `${h}h ago`;
    if (day < 7) return `${day}d ago`;
    return date.toLocaleDateString();
  }

  function esc(str) {
    const s = String(str || '');
    if (_pfWasm && s.length > 0 && s.length < 4096) {
      const w = pfWasmCall('esc', s);
      if (w !== null) return w;
    }
    return s
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#039;');
  }

  window.isRunningInNativeApp = function() {
    return Boolean(
      (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.isNativeAndroidApp === 'function' && window.PaperFlowAndroid.isNativeAndroidApp()) ||
      (window.navigator && window.navigator.userAgent && window.navigator.userAgent.includes('PaperFlowAndroid'))
    );
  };

  // Prevent pinch-to-zoom and multi-touch scaling gestures completely
  window.addEventListener('touchstart', function(e) {
    if (e.touches && e.touches.length > 1) {
      e.preventDefault();
    }
  }, { passive: false });

  window.addEventListener('touchmove', function(e) {
    if (e.touches && e.touches.length > 1) {
      e.preventDefault();
    }
  }, { passive: false });

  window.addEventListener('gesturestart', function(e) { e.preventDefault(); });
  window.addEventListener('gesturechange', function(e) { e.preventDefault(); });
  window.addEventListener('gestureend', function(e) { e.preventDefault(); });

  window.showToast = function(msg) {
    if (!msg) return;
    const isApp = window.isRunningInNativeApp();
    // In the native app, remove the "Signed in as @" popup
    if (isApp && typeof msg === 'string' && msg.toLowerCase().includes('signed in as')) {
      return;
    }
    const t = document.getElementById('toast');
    if (!t) return;
    clearTimeout(window.__toastTimeout);
    clearTimeout(window.__toastClearTextTimeout);
    t.textContent = msg;
    t.classList.add('show');
    window.__toastTimeout = setTimeout(() => {
      t.classList.remove('show');
      window.__toastClearTextTimeout = setTimeout(() => {
        if (!t.classList.contains('show')) {
          t.textContent = '';
        }
      }, 280);
    }, 2400);
  };

  // ── SERVICE WORKER, PUSH SYNC & OFFLINE CONNECTIVITY ──────────────────────
  function syncOnlineConnectivityUI() {
    const offlineBanner = document.getElementById('offlineConnectivityBanner');
    const isOnline = navigator.onLine !== false;
    offlineBanner?.classList.toggle('show', !isOnline);
  }
  window.addEventListener('online', () => {
    syncOnlineConnectivityUI();
    showToast('Back online — synced with Paper Flow.');
  });
  window.addEventListener('offline', () => {
    syncOnlineConnectivityUI();
    showToast('Offline Mode — starred flows on your phone remain available.');
  });

  // Poll server background notifications queue (catches developer flows, replies & messages that arrived while app/tab was inactive)
  let lastBgPollTs = Number(localStorage.getItem('pf_last_bg_notif_ts')) || (Date.now() - 10 * 60 * 1000);
  async function pollBackgroundNotificationsClient() {
    try {
      const baseOrigin = getApiBaseOrigin();
      const userKey = currentUser ? currentUser.usernameLower : '';
      const res = await fetch(`${baseOrigin}/api/background-notifications?user=${encodeURIComponent(userKey)}&since=${lastBgPollTs}&t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !Array.isArray(data.items) || data.items.length === 0) return;

      for (const item of data.items) {
        if (!item || !item.id) continue;
        if (Number(item.ts) > lastBgPollTs) {
          lastBgPollTs = Number(item.ts);
          localStorage.setItem('pf_last_bg_notif_ts', String(lastBgPollTs));
        }
        if (!seenReplyIdsSet.has(item.id)) {
          seenReplyIdsSet.add(item.id);
          saveSeenReplyIdsSet();
          sendSystemAndInAppReplyNotification({
            title: item.title || 'Paper Flow Alert',
            body: item.body || 'New update on Paper Flow',
            postId: item.postId || null
          });
        }
      }
    } catch (e) {}
  }

  setInterval(() => {
    if (!document.hidden) pollBackgroundNotificationsClient();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollBackgroundNotificationsClient();
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      const userKey = currentUser ? currentUser.usernameLower : '';
      navigator.serviceWorker.controller.postMessage({ type: 'CHECK_BG_NOTIFICATIONS_NOW', username: userKey });
    }
  });
  window.addEventListener('focus', pollBackgroundNotificationsClient);

  // Register Service Worker, Sync Active User for Background Notifications & Handle Deep-Links
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        const userKey = currentUser ? currentUser.usernameLower : '';
        if (reg.active) {
          reg.active.postMessage({ type: 'SYNC_NOTIF_USER', username: userKey });
          reg.active.postMessage({ type: 'CHECK_BG_NOTIFICATIONS_NOW', username: userKey });
        }
        if ('periodicSync' in reg) {
          reg.periodicSync.register('paperflow-bg-notif-sync', { minInterval: 60 * 1000 }).catch(() => {});
        }
        if ('sync' in reg) {
          reg.sync.register('paperflow-bg-notif-sync').catch(() => {});
        }
      }).catch(() => {});
    });
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (!event.data) return;
      if (event.data.type === 'TRIGGER_NATIVE_NOTIFICATION') {
        try {
          if (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.showNotification === 'function') {
            window.PaperFlowAndroid.showNotification(
              String(event.data.title || 'Paper Flow'),
              String(event.data.body || ''),
              String(event.data.postId || '')
            );
          }
        } catch (e) {}
      } else if (event.data.type === 'OPEN_POST_FROM_NOTIFICATION' && event.data.postId) {
        if (String(event.data.postId).startsWith('__pm__') || String(event.data.postId).startsWith('__msgreq__')) {
          switchViewMode('messages');
        } else {
          jumpToFlowFromReply(event.data.postId);
        }
      }
    });
  }

  // Handle Manifest App Shortcuts (?view=messages, ?view=board, ?action=compose, ?post=...)
  (function handleAppLaunchParams() {
    try {
      const params = new URLSearchParams(window.location.search);
      const viewParam = params.get('view');
      const actionParam = params.get('action');
      const postParam = params.get('post');
      if (viewParam === 'messages' && currentUser) {
        setTimeout(() => switchViewMode('messages'), 120);
      } else if (viewParam === 'my-flows' && currentUser) {
        setTimeout(() => switchViewMode('my-flows'), 120);
      } else if (actionParam === 'compose') {
        setTimeout(() => openComposeModal(), 180);
      } else if (postParam) {
        setTimeout(() => jumpToFlowFromReply(postParam), 250);
      }
    } catch (e) {}
  })();

  // ── NATIVE ANDROID APK HARDWARE BACK BUTTON & RUNTIME BRIDGE ──────────────
  window.handleAndroidBackButton = function () {
    const shareModal = document.getElementById('shareFlowModalBackdrop');
    if (shareModal && shareModal.classList.contains('open')) {
      closeShareFlowModal();
      return true;
    }
    const lightbox = document.getElementById('lightboxBackdrop');
    if (lightbox && lightbox.classList.contains('open')) {
      closeLightbox();
      return true;
    }
    const profileModal = document.getElementById('userProfileModalBackdrop');
    if (profileModal && profileModal.classList.contains('open')) {
      closeUserProfileModal();
      return true;
    }
    const authModal = document.getElementById('authModalBackdrop');
    if (authModal && authModal.classList.contains('open')) {
      closeAuthModal();
      return true;
    }
    const composeModal = document.getElementById('composeModalBackdrop');
    if (composeModal && composeModal.classList.contains('open')) {
      closeComposeModal();
      return true;
    }
    const aboutModal = document.getElementById('aboutModalBackdrop');
    if (aboutModal && aboutModal.classList.contains('open')) {
      closeAboutModal();
      return true;
    }
    const sidePanel = document.getElementById('sidePanel');
    if (sidePanel && sidePanel.classList.contains('open')) {
      toggleSidePanel(false);
      return true;
    }
    if (activeViewMode === 'messages') {
      const shell = document.getElementById('paperMessagesShell');
      if (shell && shell.classList.contains('mobile-chat-open')) {
        closeMobilePmChat();
        return true;
      }
      switchViewMode('board');
      return true;
    }
    if (activeViewMode !== 'board') {
      switchViewMode('board');
      return true;
    }
    return false;
  };

  window.downloadPaperFlowApk = async function (event, btnEl) {
    if (event) event.preventDefault();
    const host = String(window.location.hostname || '').toLowerCase();
    const isInsideBundledApk = (
      host === 'appassets.androidplatform.net' ||
      !window.location.origin ||
      window.location.origin.startsWith('file:')
    );
    const isWebView = window.isRunningInNativeApp() || /; wv\)|FBAN|FBAV|Instagram|Line\//i.test(navigator.userAgent || '');

    // Direct URL targeting the latest v1.1.0 APK
    const directApkUrl = isInsideBundledApk
      ? `${CLOUD_API_ORIGIN}/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`
      : `/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`;

    if (isWebView || isInsideBundledApk) {
      showToast('Starting Paper-Flow.apk (v1.1.0) download…');
      window.location.href = directApkUrl;
      return false;
    }

    const origText = btnEl ? btnEl.textContent : 'Download APK (v1.1.0) ↓';
    if (btnEl) {
      btnEl.textContent = 'Downloading APK…';
      btnEl.style.pointerEvents = 'none';
      btnEl.style.opacity = '0.8';
    }

    // Try same-origin paths first (serves the freshly built APK directly), then Cloud Run & live web fallbacks
    const candidateUrls = [
      `/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`,
      `/download/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`,
      `/api/download-apk?v=1.1.0&t=${Date.now()}`,
      `/public/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`,
      `${CLOUD_API_ORIGIN}/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`,
      `${LIVE_WEB_ORIGIN}/Paper-Flow.apk?v=1.1.0&t=${Date.now()}`
    ];

    try {
      let validBuffer = null;

      for (const url of candidateUrls) {
        try {
          const isSameOrigin = url.startsWith('/');
          const res = await fetch(url, {
            method: 'GET',
            credentials: isSameOrigin ? 'same-origin' : 'omit',
            cache: 'no-store'
          });
          if (!res.ok) continue;
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) continue;

          const buf = await res.arrayBuffer();
          if (buf && buf.byteLength > 200000) {
            const head = new Uint8Array(buf, 0, 4);
            // Verify ZIP / APK magic bytes: PK\x03\x04 (0x50, 0x4B, 0x03, 0x04)
            if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
              validBuffer = buf;
              break;
            }
          }
        } catch (innerErr) {}
      }

      if (validBuffer) {
        const blob = new Blob([validBuffer], { type: 'application/vnd.android.package-archive' });
        const blobUrl = URL.createObjectURL(blob);
        const tempLink = document.createElement('a');
        tempLink.style.display = 'none';
        tempLink.href = blobUrl;
        tempLink.setAttribute('download', 'Paper-Flow.apk');
        document.body.appendChild(tempLink);
        tempLink.click();
        setTimeout(() => {
          try {
            document.body.removeChild(tempLink);
            URL.revokeObjectURL(blobUrl);
          } catch (e) {}
        }, 60000);

        if (btnEl) btnEl.textContent = '✓ APK Downloaded!';
        showToast('Updated Paper-Flow.apk (v1.1.0) downloaded! Tap the file to install.');
        setTimeout(() => {
          if (btnEl) btnEl.textContent = origText;
        }, 3500);
        return false;
      }

      // Fallback to direct same-origin / live web APK file
      window.location.href = directApkUrl;
    } catch (err) {
      window.location.href = directApkUrl;
    } finally {
      if (btnEl) {
        btnEl.style.pointerEvents = '';
        btnEl.style.opacity = '';
        setTimeout(() => {
          if (btnEl && btnEl.textContent === 'Downloading APK…') {
            btnEl.textContent = origText;
          }
        }, 2500);
      }
    }
    return false;
  };

  const OBSIDIAN_SUDOKU_FALLBACK_URL = '/Obsidian-Sudoku.apk?v=1.0.0-b8';
  const OBSIDIAN_SUDOKU_GITHUB_FALLBACK = 'https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/Obsidian-Sudoku.apk';

  async function resolveObsidianSudokuApkUrl() {
    const baseOrigin = getApiBaseOrigin();

    // 1. Try local server API endpoint first for instant same-origin resolution
    try {
      const infoRes = await fetch(baseOrigin + '/api/sudoku-info', { cache: 'no-store' });
      if (infoRes.ok) {
        const info = await infoRes.json();
        if (info && info.apkUrl) {
          const badge = document.getElementById('obsidianUpdatedBadge');
          if (badge && info.tag) {
            badge.textContent = `${info.tag} · v${info.versionName}`;
          }
          return baseOrigin + info.apkUrl;
        }
      }
    } catch (e) {}

    // 2. Query GitHub releases for SudokuClash with no-store to pick up latest build
    try {
      const scRes = await fetch('https://api.github.com/repos/ArnavSri21/SudokuClash/releases', { cache: 'no-store' });
      if (scRes.ok) {
        const releases = await scRes.json();
        if (Array.isArray(releases) && releases.length > 0) {
          for (const rel of releases) {
            if (rel && Array.isArray(rel.assets)) {
              const preferred = rel.assets.find(a =>
                a && a.browser_download_url && (a.name === 'Obsidian-Sudoku.apk' || a.name === 'obsidian-sudoku-debug.apk') && (!a.state || a.state === 'uploaded')
              ) || rel.assets.find(a =>
                a && a.browser_download_url && a.name && a.name.toLowerCase().endsWith('.apk') && (!a.state || a.state === 'uploaded')
              );
              if (preferred) {
                return preferred.browser_download_url;
              }
            }
          }
        }
      }
    } catch (e) {}

    return baseOrigin ? (baseOrigin + OBSIDIAN_SUDOKU_FALLBACK_URL) : OBSIDIAN_SUDOKU_FALLBACK_URL;
  }

  window.downloadObsidianSudokuApk = async function (event, btnEl) {
    if (event) event.preventDefault();
    const origText = btnEl ? btnEl.textContent : 'Download APK ↓';
    const baseOrigin = getApiBaseOrigin();
    const isApp = window.isRunningInNativeApp();

    const candidateUrls = [
      (btnEl && btnEl.href && !btnEl.href.includes('/releases/download/v1.0.2/')) ? btnEl.href : null,
      baseOrigin + '/Obsidian-Sudoku.apk?v=1.0.0-b8',
      baseOrigin + '/download/Obsidian-Sudoku.apk?v=1.0.0-b8',
      '/Obsidian-Sudoku.apk?v=1.0.0-b8',
      OBSIDIAN_SUDOKU_GITHUB_FALLBACK,
      'https://github.com/ArnavSri21/SudokuClash/releases/download/v1.0.0/obsidian-sudoku-debug.apk',
      'https://github.com/ArnavSri21/SudokuClash/releases/download/debug-build-8-3a5adcd/Obsidian-Sudoku.apk'
    ].filter(Boolean);

    const directApkUrl = candidateUrls[0];

    if (btnEl) {
      btnEl.textContent = 'Downloading APK…';
      btnEl.style.pointerEvents = 'none';
      btnEl.style.opacity = '0.85';
    }
    showToast('Downloading updated Obsidian Sudoku APK (v1.0.0)…');

    // If inside native Android app, trigger direct browser/download Intent immediately
    if (isApp) {
      window.location.href = directApkUrl;
      if (btnEl) {
        setTimeout(() => {
          btnEl.textContent = origText;
          btnEl.style.pointerEvents = '';
          btnEl.style.opacity = '';
        }, 2500);
      }
      return false;
    }

    // In web browsers, fetch the APK blob with ZIP magic bytes verification for 100% reliable direct download
    try {
      let validBuffer = null;
      for (const targetUrl of candidateUrls) {
        try {
          const fetchRes = await fetch(targetUrl, {
            method: 'GET',
            headers: { 'Accept': 'application/vnd.android.package-archive,*/*' },
            cache: 'no-store'
          });
          if (fetchRes.ok) {
            const buf = await fetchRes.arrayBuffer();
            if (buf && buf.byteLength > 1000000) {
              const head = new Uint8Array(buf.slice(0, 4));
              // Verify ZIP / APK magic bytes: PK\x03\x04 (0x50, 0x4B, 0x03, 0x04)
              if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
                validBuffer = buf;
                break;
              }
            }
          }
        } catch (innerErr) {}
      }

      if (validBuffer) {
        const blob = new Blob([validBuffer], { type: 'application/vnd.android.package-archive' });
        const blobUrl = URL.createObjectURL(blob);
        const tempLink = document.createElement('a');
        tempLink.style.display = 'none';
        tempLink.href = blobUrl;
        tempLink.setAttribute('download', 'Obsidian-Sudoku.apk');
        document.body.appendChild(tempLink);
        tempLink.click();
        setTimeout(() => {
          try {
            document.body.removeChild(tempLink);
            URL.revokeObjectURL(blobUrl);
          } catch (e) {}
        }, 60000);

        if (btnEl) btnEl.textContent = '✓ APK Downloaded!';
        showToast('Updated Obsidian-Sudoku.apk downloaded! Tap the file to install.');
        setTimeout(() => {
          if (btnEl) btnEl.textContent = origText;
        }, 3500);
        return false;
      }

      // Fallback
      window.location.href = directApkUrl;
    } catch (err) {
      window.location.href = directApkUrl;
    } finally {
      if (btnEl) {
        btnEl.style.pointerEvents = '';
        btnEl.style.opacity = '';
        setTimeout(() => {
          if (btnEl && btnEl.textContent === 'Downloading APK…') {
            btnEl.textContent = origText;
          }
        }, 2500);
      }
    }
    return false;
  };

  resolveObsidianSudokuApkUrl().then((url) => {
    const btn = document.getElementById('obsidianSudokuDownloadBtn');
    if (btn && url) {
      btn.href = url;
    }
  }).catch(() => {});

  (async function syncNativeAndroidAndUpdates() {
    try {
      const isApp = window.isRunningInNativeApp();
      const apkSection = document.getElementById('paperflowApkSection');
      const updateSection = document.getElementById('paperflowUpdateSection');
      const baseOrigin = getApiBaseOrigin();

      if (isApp) {
        if (apkSection) apkSection.style.display = 'none';

        try {
          const BUNDLED_APK_VERSION_CODE = 9; // v1.1.0
          const bridgeVersionCode = (window.PaperFlowAndroid && typeof window.PaperFlowAndroid.getAppVersionCode === 'function')
            ? window.PaperFlowAndroid.getAppVersionCode()
            : 2;
          const currentVersionCode = Math.max(BUNDLED_APK_VERSION_CODE, bridgeVersionCode);

          const res = await fetch(baseOrigin + '/api/app-version', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (data && data.latestVersionCode && data.latestVersionCode > currentVersionCode) {
              if (updateSection) {
                updateSection.style.display = 'block';
                const badge = document.getElementById('updateVersionBadge');
                const title = document.getElementById('updateTitle');
                const notes = document.getElementById('updateNotes');
                const btn = document.getElementById('btnInstallUpdate');
                if (badge && data.latestVersionName) badge.textContent = `v${data.latestVersionName}`;
                if (title && data.title) title.textContent = data.title;
                if (notes && data.releaseNotes) notes.textContent = data.releaseNotes;
                if (btn && data.apkUrl) {
                  btn.href = data.apkUrl.startsWith('http') ? data.apkUrl : (baseOrigin + data.apkUrl);
                }
              }
            } else {
              if (updateSection) updateSection.style.display = 'none';
            }
          }
        } catch (err) {
          if (updateSection) updateSection.style.display = 'none';
        }
        return;
      }

      if (updateSection) updateSection.style.display = 'none';
      if (apkSection) apkSection.style.display = 'block';

      if ('caches' in window) {
        caches.keys().then((keys) => {
          keys.forEach((k) => {
            caches.open(k).then((cache) => {
              cache.delete('/Paper-Flow.apk');
              cache.delete('/public/Paper-Flow.apk');
              cache.delete('/download/Paper-Flow.apk');
              cache.delete('/api/download-apk');
              cache.delete('/Obsidian-Sudoku.apk');
              cache.delete('/public/Obsidian-Sudoku.apk');
              cache.delete('/download/Obsidian-Sudoku.apk');
              cache.delete('/download/obsidian-sudoku-debug.apk');
              cache.delete('/api/download-sudoku-apk');
            }).catch(() => {});
          });
        }).catch(() => {});
      }
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistrations().then((regs) => {
          regs.forEach((r) => r.update().catch(() => {}));
        }).catch(() => {});
      }
    } catch (e) {}
  })();

  // Initial render of Auth UI, board flows, AI Tech News column sync, automatic AI taste analysis & connectivity state
  renderAuthUI();
  syncOnlineConnectivityUI();
  renderAll();
  setTimeout(() => {
    if (typeof window.syncLiquidGlassNavPill === 'function') {
      window.syncLiquidGlassNavPill();
    }
    if (typeof window.syncTopSliderPill === 'function') {
      window.syncTopSliderPill();
    }
  }, 100);
  // Load balanced & personalized news + public followable channels strictly on website open (zero background timers / zero Firebase news load)
  fetchAndSyncAiTechNews(false);
  fetchAndSyncPublicChannels().then(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const qChannel = params.get('channel') || (window.location.pathname.startsWith('/c/') ? window.location.pathname.slice(3).split('/')[0] : '');
      if (qChannel && getChannelBySlug(qChannel)) {
        window.openPublicChannel(qChannel, 'posts');
      }
    } catch (e) {}
  });
  pollBackgroundNotificationsClient();
