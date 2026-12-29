<meta charset="UTF-8" />
<script>
  // Ensure window.fetch is writable so browser extensions / interceptors do not throw
  // "TypeError: Cannot set property fetch of #<Window> which has only a getter"
  (function () {
    try {
      var origFetch = window.fetch ? window.fetch.bind(window) : null;
      if (origFetch) {
        Object.defineProperty(window, 'fetch', {
          configurable: true,
          enumerable: true,
          get: function () { return origFetch; },
          set: function (fn) { origFetch = fn; }
        });
      }
    } catch (e) {}
  })();
</script>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover"/>
<title>Paper Flow — Anonymous & Open</title>
<meta name="description" content="Share anonymous confessions, stories, opinions, and questions in real time, and chat privately with end-to-end encrypted Paper Messages on Paper Flow." />
<meta name="keywords" content="Paper Flow, anonymous confessions, open memo board, real-time stories, anonymous community, encrypted messaging, Paper Messages, Arnav Srivastava, anonymous forum" />
<meta name="author" content="Arnav Srivastava" />
<meta name="creator" content="Arnav Srivastava" />
<meta name="publisher" content="Paper Flow" />
<meta name="application-name" content="Paper Flow" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="default" />
<meta name="apple-mobile-web-app-title" content="Paper Flow" />
<meta name="color-scheme" content="light dark" />
<meta name="theme-color" content="#1a1209" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#0f0d0b" media="(prefers-color-scheme: dark)" />
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
<meta name="googlebot" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1" />
<meta name="bingbot" content="index, follow, max-snippet:-1, max-image-preview:large" />
<meta name="google-site-verification" content="google-site-verification-paperflow" />
<link rel="manifest" href="/manifest.json" />
<link rel="canonical" id="seoCanonicalLink" href="https://paperflow.hs.vc/" />

<!-- Favicon, PWA Icons & iOS Touch Icons -->
<link rel="icon" type="image/svg+xml" href="/icon.svg" />
<link rel="icon" type="image/png" sizes="192x192" href="/pwa-192x192.png" />
<link rel="icon" type="image/png" sizes="512x512" href="/pwa-512x512.png" />
<link rel="shortcut icon" type="image/png" href="/pwa-192x192.png" />
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />

<!-- OpenGraph / Facebook / Discord / LinkedIn Social Cards -->
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Paper Flow" />
<meta property="og:locale" content="en_US" />
<meta property="og:title" content="Paper Flow — Anonymous & Open" />
<meta property="og:description" content="Share anonymous confessions, stories, opinions, and questions in real time, and chat privately with end-to-end encrypted Paper Messages on Paper Flow." />
<meta property="og:url" id="seoOgUrl" content="https://paperflow.hs.vc/" />
<meta property="og:image" id="seoOgImage" content="https://paperflow.hs.vc/pwa-512x512.png" />
<meta property="og:image:width" content="512" />
<meta property="og:image:height" content="512" />
<meta property="og:image:type" content="image/png" />
<meta property="og:image:alt" content="Paper Flow — Anonymous & Open real-time community memo board and encrypted Paper Messages" />

<!-- Twitter / X Large Summary Card -->
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="Paper Flow — Anonymous & Open" />
<meta name="twitter:description" content="Share anonymous confessions, stories, opinions, and questions in real time, and chat privately with end-to-end encrypted Paper Messages on Paper Flow." />
<meta name="twitter:image" id="seoTwitterImage" content="https://paperflow.hs.vc/pwa-512x512.png" />
<meta name="twitter:image:alt" content="Paper Flow — Anonymous & Open real-time community memo board" />

<!-- Schema.org Structured Data (JSON-LD) for Google Search Rich Snippets & Sitelinks -->
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebApplication",
      "@id": "https://paperflow.hs.vc/#webapp",
      "name": "Paper Flow — Anonymous & Open",
      "alternateName": "Paper Flow By Arnav Srivastava",
      "url": "https://paperflow.hs.vc/",
      "image": "https://paperflow.hs.vc/pwa-512x512.png",
      "applicationCategory": "SocialNetworkingApplication",
      "operatingSystem": "All",
      "browserRequirements": "Requires JavaScript and modern web browser",
      "description": "Share anonymous confessions, stories, opinions, and questions in real time, and chat privately with end-to-end encrypted Paper Messages on Paper Flow.",
      "featureList": [
        "Real-time anonymous confessions, stories, opinions, news, and questions board",
        "Zero-verification handle registration with customizable profile and bio",
        "End-to-end AES-256-GCM encrypted Paper Messages with request-gated chats",
        "Instant desktop and mobile reply notifications",
        "AI-Customized News column with Google search grounding",
        "Offline phone storage for starred flows",
        "Native Android APK with instant snapshot share sheet"
      ],
      "author": {
        "@type": "Person",
        "name": "Arnav Srivastava",
        "url": "https://github.com/ArnavSri21"
      },
      "downloadUrl": "https://paperflow.hs.vc/Paper-Flow.apk",
      "offers": {
        "@type": "Offer",
        "price": "0",
        "priceCurrency": "USD"
      }
    },
    {
      "@type": "WebSite",
      "@id": "https://paperflow.hs.vc/#website",
      "name": "Paper Flow",
      "alternateName": "Paper Flow — Anonymous & Open",
      "url": "https://paperflow.hs.vc/",
      "description": "An anonymous, open, real-time memo board for sharing confessions, stories, opinions, news, and questions.",
      "publisher": {
        "@type": "Person",
        "name": "Arnav Srivastava"
      },
      "potentialAction": {
        "@type": "SearchAction",
        "target": {
          "@type": "EntryPoint",
          "urlTemplate": "https://paperflow.hs.vc/?q={search_term_string}"
        },
        "query-input": "required name=search_term_string"
      }
    },
    {
      "@type": "BreadcrumbList",
      "itemListElement": [
        {
          "@type": "ListItem",
          "position": 1,
          "name": "Home",
          "item": "https://paperflow.hs.vc/"
        },
        {
          "@type": "ListItem",
          "position": 2,
          "name": "The Flow Board",
          "item": "https://paperflow.hs.vc/?view=board"
        },
        {
          "@type": "ListItem",
          "position": 3,
          "name": "AI Tech News",
          "item": "https://paperflow.hs.vc/?view=news"
        }
      ]
    },
    {
      "@type": "Organization",
      "name": "Paper Flow",
      "url": "https://paperflow.hs.vc/",
      "logo": "https://paperflow.hs.vc/pwa-512x512.png",
      "founder": {
        "@type": "Person",
        "name": "Arnav Srivastava",
        "sameAs": [
          "https://github.com/ArnavSri21"
        ]
      }
    },
    {
      "@type": "FAQPage",
      "mainEntity": [
        {
          "@type": "Question",
          "name": "How does identity work on Paper Flow?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Paper Flow requires zero personal verification—no email address, phone number, or social media linking. You pick any handle or alias so people can converse with you on the board and in Paper Messages without tying back to your real-life identity."
          }
        },
        {
          "@type": "Question",
          "name": "Are Paper Messages encrypted?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Yes. Paper Messages and short request notes are end-to-end encrypted in the browser using AES-256-GCM, and users must accept a short request message before full chat is unlocked."
          }
        },
        {
          "@type": "Question",
          "name": "How do I install the Paper Flow app on Android?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "You can download the Paper Flow Android APK directly from the website at https://paperflow.hs.vc/Paper-Flow.apk, featuring native image snapshot sharing, background notifications, and offline flow storage."
          }
        }
      ]
    }
  ]
}
</script>

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400&family=IBM+Plex+Mono:wght@400;500&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">
