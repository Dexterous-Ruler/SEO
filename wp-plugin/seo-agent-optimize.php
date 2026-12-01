<?php
/**
 * Plugin Name: SEO Agent — Live Optimize (WebP · Schema · CSS)
 * Description: The "apply" layer for wp-seo-agent. Lets the agent improve the LIVE
 *   site WITHOUT editing page content (safe on Elementor): (1) serves WebP for any
 *   image that has a .webp sibling when the browser supports it — so the WebP files
 *   the agent uploads are actually used; (2) injects per-page JSON-LD schema;
 *   (3) injects site-wide custom CSS; (4) inserts internal/external links into
 *   page content AND Elementor widgets (/insert-link). REST endpoints let the agent
 *   store schema/CSS and add links. Everything is reversible (clear the value/delete).
 * Version:     1.23.0
 * Author:      wp-seo-agent
 *
 * INSTALL: copy to wp-content/mu-plugins/ (create the folder if it doesn't exist).
 *          mu-plugins auto-activate and can't be turned off by accident.
 */

if (!defined('ABSPATH')) { exit; }

class SEO_Agent_Optimize {

    const VERSION = '1.23.0';   // single source of truth (keep in sync with the header above)

    /* Sentinel-owned SEO meta keys. Written by the agent via core REST post-meta
       (so they MUST be registered with show_in_rest), rendered into <head> by us
       ONLY on sites where no SEO plugin owns <head> — see render_meta(). */
    const META_KEYS = ['_seoagent_meta_title', '_seoagent_meta_description', '_seoagent_canonical'];

    private $meta_buf = false;  // true while our <head> buffer is open (keeps ob_start/ob_end balanced)
    private $gen_buf  = false;  // true while the generator-strip buffer is open

    public function __construct() {
        // Priority 99 so custom post types (registered on init at the default priority 10)
        // already exist when we enumerate public types to register our meta on them.
        add_action('init', [$this, 'register_meta_keys'], 99);
        add_action('template_redirect', [$this, 'gen_buf_start'], 0);
        add_action('template_redirect', [$this, 'start_webp_buffer'], 1);
        // Wrap wp_head in a buffer (priority 0 → 999) so we can inject a missing
        // <title>/description/canonical from our meta without ever duplicating one
        // the theme or an SEO plugin already printed.
        add_action('wp_head', [$this, 'meta_buffer_start'], 0);
        add_action('wp_head', [$this, 'output_jsonld'], 99);
        add_action('wp_head', [$this, 'output_css'], 100);
        add_action('wp_footer', [$this, 'output_a11y_js'], 5);
        add_action('wp_head', [$this, 'meta_buffer_end'], 999);
        add_action('rest_api_init', [$this, 'routes']);
        add_action('init', [$this, 'register_geo_settings']);
        add_action('parse_request', [$this, 'serve_llms_txt'], 1);
        add_filter('robots_txt', [$this, 'append_ai_robots'], 20, 2);
        // Kill generator meta: some themes here ship a STALE fake "Drupal 11" generator tag
        // (confuses crawlers + auditors about the actual CMS) — and hiding the real version
        // is standard hardening anyway.
        remove_action('wp_head', 'wp_generator');
        add_filter('the_generator', '__return_empty_string');
        // UX beacon (RUM) — INERT by default: prints nothing unless the
        // seoagent_ux_beacon option is present AND armed===true (see output_ux_beacon).
        add_action('wp_footer', [$this, 'output_ux_beacon'], 20);
        // First-party consent banner — INERT by default: prints nothing unless the
        // seoagent_consent_banner option is present AND enabled===true. For sites with
        // no third-party CMP, this gates the UX beacon (sets seoagent_consent=statistics).
        add_action('wp_footer', [$this, 'output_consent_banner'], 18);
        // When the first-party banner is enabled AND consent isn't yet granted, neutralise
        // known third-party tracker scripts (Hotjar/GA/Meta/Clarity) until consent.
        add_action('template_redirect', [$this, 'start_consent_blocker'], 2);
        add_action('wp_head', [$this, 'output_404_marker'], 1);
        // Feed approved agent meta into a third-party SEO plugin's OWN output (Yoast /
        // SEOPress / AIOSEO / Rank Math) so applied title/description/canonical fixes render
        // on sites where that plugin owns <head>. See seo_bridge_* below.
        add_filter('wpseo_title', [$this, 'seo_bridge_title'], 20);
        add_filter('wpseo_metadesc', [$this, 'seo_bridge_desc'], 20);
        add_filter('wpseo_canonical', [$this, 'seo_bridge_canon'], 20);
        // Yoast OpenGraph + Twitter so the social card matches the approved title/desc.
        add_filter('wpseo_opengraph_title', [$this, 'seo_bridge_title'], 20);
        add_filter('wpseo_opengraph_desc', [$this, 'seo_bridge_desc'], 20);
        add_filter('wpseo_twitter_title', [$this, 'seo_bridge_title'], 20);
        add_filter('wpseo_twitter_description', [$this, 'seo_bridge_desc'], 20);
        add_filter('seopress_titles_title', [$this, 'seo_bridge_title'], 20);
        add_filter('seopress_titles_desc', [$this, 'seo_bridge_desc'], 20);
        add_filter('seopress_titles_canonical', [$this, 'seo_bridge_canon'], 20);
        add_filter('aioseo_title', [$this, 'seo_bridge_title'], 20);
        add_filter('aioseo_description', [$this, 'seo_bridge_desc'], 20);
        add_filter('aioseo_canonical_url', [$this, 'seo_bridge_canon'], 20);
        // Rank Math too, so meta-apply is detection-INDEPENDENT: a correctly-detected
        // RankMath site writes rank_math_* keys natively (bridge no-ops, _seoagent empty),
        // but if stack detection misses it the agent's _seoagent_* values still render here.
        add_filter('rank_math/frontend/title', [$this, 'seo_bridge_title'], 20);
        add_filter('rank_math/frontend/description', [$this, 'seo_bridge_desc'], 20);
        add_filter('rank_math/frontend/canonical', [$this, 'seo_bridge_canon'], 20);
        add_filter('rank_math/opengraph/facebook/og_title', [$this, 'seo_bridge_title'], 20);
        add_filter('rank_math/opengraph/facebook/og_description', [$this, 'seo_bridge_desc'], 20);
        add_filter('rank_math/opengraph/twitter/twitter_title', [$this, 'seo_bridge_title'], 20);
        add_filter('rank_math/opengraph/twitter/twitter_description', [$this, 'seo_bridge_desc'], 20);
        /* Applied metadata goes through CORE /wp/v2/{type}/{id}, never one of this
           plugin's own routes — so it never reached purge(), and a cached page kept
           serving the OLD head until the cache expired on its own. That is a large
           part of why an approved fix reads as "not applied" when you check it
           (verified on goodfor.app: the new og:* tags were live only with a
           cache-busting query). Purge whenever one of the meta keys we render changes. */
        foreach (['added_post_meta', 'updated_post_meta', 'deleted_post_meta'] as $h) {
            add_action($h, [$this, 'purge_on_meta_change'], 10, 3);
        }
    }

    /* Purge caches when an SEO meta key this plugin renders is written. $meta_id is
       first for these hooks; we only care about the post id and key. */
    public function purge_on_meta_change($meta_id, $post_id, $meta_key) {
        $k = (string) $meta_key;
        if (strpos($k, '_seoagent_') !== 0 && strpos($k, 'rank_math_') !== 0) return;
        if (function_exists('clean_post_cache')) clean_post_cache($post_id);
        if (function_exists('rocket_clean_post')) rocket_clean_post($post_id);
        // Server-level LSCache: purge just this URL rather than the whole vhost — a
        // 40-page repair would otherwise cold-start the entire site forty times over.
        $u = get_permalink($post_id);
        $path = $u ? parse_url($u, PHP_URL_PATH) : '';
        if ($path && !headers_sent()) { @header('X-LiteSpeed-Purge: ' . $path); return; }
        $this->purge();
    }

    /* ── Sentinel-owned SEO meta: register for REST so writes actually stick ───
       A POST to /wp/v2/{type}/{id} with an UNREGISTERED meta key returns 200 OK
       but silently DISCARDS the value (the silent-failure trap). Registering the
       keys makes the agent's apply-meta writes (verify-after-write) succeed. */
    public function register_meta_keys() {
        $auth = function () { return current_user_can('edit_posts'); };
        // Register on EVERY REST-enabled post type — not just post/page. Custom post types
        // (e.g. settlement's `expertise` / `client-story`) otherwise reject the REST meta
        // write silently (200 OK, value discarded) — why the cross-site brand fix "returned
        // OK but did NOT stick". Use show_in_rest (NOT public) as the filter, since a CPT
        // can be REST-exposed without being `public`, and add custom-fields support so the
        // REST meta endpoint is actually mounted for it.
        $types = get_post_types(['show_in_rest' => true], 'names');
        $types = array_values(array_unique(array_merge(['post', 'page'], (array) $types)));
        foreach ($types as $obj) {
            if (!post_type_supports($obj, 'custom-fields')) add_post_type_support($obj, 'custom-fields');
        }
        foreach (self::META_KEYS as $key) {
            foreach ($types as $obj) {
                register_post_meta($obj, $key, [
                    'type' => 'string', 'single' => true, 'show_in_rest' => true,
                    'auth_callback' => $auth,
                ]);
            }
        }
    }

    /* ── GEO: llms.txt + AI-bot robots rules (managed by Sentinel) ────────────
       The agent stores llms.txt content and AI-crawler robots directives as
       options; we serve /llms.txt directly and merge the robots rules into the
       virtual robots.txt. Reversible — clear the option to stop serving. */
    public function register_geo_settings() {
        register_setting('general', 'seoagent_llms_txt', ['type' => 'string', 'show_in_rest' => false]);
        register_setting('general', 'seoagent_ai_robots', ['type' => 'string', 'show_in_rest' => false]);
    }

    /* Serve /llms.txt from the stored option (parse_request hands us the WP obj), and the
       IndexNow key file /<key>.txt once Sentinel has asked for a key (see /indexnow-key). */
    public function serve_llms_txt($wp) {
        $ink = (string) get_option('seoagent_indexnow_key', '');
        if ($ink !== '' && isset($wp->request) && $wp->request === $ink . '.txt') {
            header('Content-Type: text/plain; charset=utf-8');
            header('X-Robots-Tag: noindex');
            echo $ink;
            exit;
        }
        if (isset($wp->request) && $wp->request === 'llms.txt') {
            $c = get_option('seoagent_llms_txt', '');
            if ($c !== '') {
                header('Content-Type: text/plain; charset=utf-8');
                header('X-Robots-Tag: noindex');
                echo $c;
                exit;
            }
        }
    }

    /* Merge stored AI-bot directives into the virtual robots.txt output. */
    public function append_ai_robots($output, $public) {
        if (!$public) return $output;
        $r = get_option('seoagent_ai_robots', '');
        if ($r !== '') {
            $output = rtrim($output) . "\n\n# AI crawler directives (managed by Sentinel)\n" . $r . "\n";
        }
        return $output;
    }

    /* True when a real SEO plugin owns <head>. On those sites we stay dormant —
       the plugin (and the agent's rank_math_* writes) handle meta, so we must not
       add a second tag. On "none" sites this is false and we fill the gaps. */
    private function seo_plugin_owns_head() {
        return defined('RANK_MATH_VERSION') || class_exists('RankMath')
            || defined('WPSEO_VERSION')
            || defined('AIOSEO_VERSION') || function_exists('aioseo')
            || defined('SEOPRESS_VERSION');
    }

    public function meta_buffer_start() {
        if (is_admin() || is_feed() || (!is_singular() && !is_post_type_archive())) return;
        if ($this->seo_plugin_owns_head()) return;
        $this->meta_buf = true;
        ob_start([$this, 'render_meta']);
    }
    public function meta_buffer_end() {
        if ($this->meta_buf) { $this->meta_buf = false; @ob_end_flush(); }
    }

    /* Buffer callback: inject our meta into the captured wp_head HTML, but only a
       tag that isn't already present (no duplicates). Title replaces the theme's
       <title> inner text; description/canonical are appended if missing. */
    /* ── Generator-meta strip — FULL-PAGE buffer ────────────────────────────────
       These sites print a HARDCODED (and false) "Drupal 11" generator meta. Verified
       live that it is NOT emitted through wp_head at all — it sits in the theme
       template — so neither remove_action('wp_head','wp_generator') (core only) nor a
       wp_head buffer can reach it. This buffers the whole response (same technique the
       WebP rewriter already uses) and strips any generator meta wherever it was printed.
       PHP applies the callback and flushes at request end, so no explicit end hook. */
    public function gen_buf_start() {
        if (is_admin() || is_feed()) return;
        if ($this->gen_buf) return;
        $this->gen_buf = true;
        ob_start([$this, 'strip_generator']);
    }
    public function strip_generator($html) {
        if (!$html || strlen($html) < 50) return $html;
        return preg_replace('/\s*<meta[^>]+name=["\']generator["\'][^>]*>\s*/i', "\n", $html);
    }

    public function render_meta($head) {
        $id = get_queried_object_id();
        $arch = !is_singular() && is_post_type_archive();
        if (!$id && !$arch) return $head;
        // agent_meta() resolves post meta on singulars and the archive option on
        // post-type archives, so both paths share one source of truth.
        $desc  = $this->agent_meta('_seoagent_meta_description');
        $canon = $this->agent_meta('_seoagent_canonical');
        $title = $this->agent_meta('_seoagent_meta_title');
        $add = '';
        if ($desc !== '' && !preg_match('/<meta[^>]+name=["\']description["\']/i', $head)) {
            $add .= "\n<meta name=\"description\" content=\"" . esc_attr($desc) . "\" data-seoagent=\"1\">";
        }
        /* Social card. On sites with no SEO plugin nothing emits og:* at all, so an
           approved description shows in Google but a shared link still renders bare
           (verified live on goodfor.app: 9/9 pages had og:description missing). Only
           added when absent, so a theme's or plugin's own tags always win. */
        if ($desc !== '' && !preg_match('/<meta[^>]+property=["\']og:description["\']/i', $head)) {
            $add .= "\n<meta property=\"og:description\" content=\"" . esc_attr($desc) . "\" data-seoagent=\"1\">";
            $add .= "\n<meta name=\"twitter:description\" content=\"" . esc_attr($desc) . "\" data-seoagent=\"1\">";
        }
        $ogt = $title !== '' ? $title : ($arch ? trim((string) post_type_archive_title('', false)) : trim((string) get_the_title($id)));
        if ($ogt !== '' && !preg_match('/<meta[^>]+property=["\']og:title["\']/i', $head)) {
            $add .= "\n<meta property=\"og:title\" content=\"" . esc_attr($ogt) . "\" data-seoagent=\"1\">";
            $add .= "\n<meta name=\"twitter:card\" content=\"summary_large_image\" data-seoagent=\"1\">";
        }
        if (!preg_match('/<meta[^>]+property=["\']og:url["\']/i', $head)) {
            $u = $canon !== '' ? $canon : ($arch ? get_post_type_archive_link((string) get_query_var('post_type')) : get_permalink($id));
            if ($u) $add .= "\n<meta property=\"og:url\" content=\"" . esc_url($u) . "\" data-seoagent=\"1\">";
        }
        if ($canon !== '' && !preg_match('/<link[^>]+rel=["\']canonical["\']/i', $head)) {
            $add .= "\n<link rel=\"canonical\" href=\"" . esc_url($canon) . "\" data-seoagent=\"1\">";
        }
        if ($add !== '') $head .= $add . "\n";
        if ($title !== '') {
            // Callback (not a replacement string) so a title containing $1/\1 can't
            // be misread as a regex backreference.
            $safe = esc_html($title);
            $new = preg_replace_callback('/<title\b([^>]*)>.*?<\/title>/is', function ($m) use ($safe) {
                return '<title' . $m[1] . '>' . $safe . '</title>';
            }, $head, 1);
            if ($new !== null) { $head = $new; }   // PCRE limit → null; never blank the <head>
        }
        return $head;
    }

    /* ── Bridge agent meta INTO a third-party SEO plugin's rendered output ────
       Yoast / SEOPress / AIOSEO own <head>, so we can't inject our own tag without
       duplicating. Instead we feed the agent's approved values (stored in the
       Sentinel-owned _seoagent_* meta, which always verify via REST) into that
       plugin's OWN final output filters, so an applied title/description/canonical
       fix actually renders. Only overrides a field the agent actually set; an empty
       value leaves the plugin's own output untouched. (RankMath sites write RankMath's
       native keys directly — see the backend field map — so they don't need this.) */
    private function agent_meta($key) {
        if (is_singular()) {
            $id = get_queried_object_id();
            return $id ? trim((string) get_post_meta($id, $key, true)) : '';
        }
        /* Post-type ARCHIVES (/team/, /glossary/) have no post to hang meta on, so
           they used to be unreachable: the repair would write the like-named Page's
           meta, verify it, and nothing would ever render. Archive copy lives in a
           site option keyed by post type instead, served through the very same
           bridge filters — which DO fire on archives — so it works identically on
           Yoast / Rank Math / AIOSEO / no-plugin sites. */
        if (is_post_type_archive()) {
            $pt = get_query_var('post_type');
            if (is_array($pt)) $pt = reset($pt);
            $pt = (string) $pt;
            if ($pt === '') return '';
            $all = get_option('seoagent_archive_meta', []);
            if (!is_array($all) || empty($all[$pt]) || !is_array($all[$pt])) return '';
            $sub = ['_seoagent_meta_title' => 'title', '_seoagent_meta_description' => 'description', '_seoagent_canonical' => 'canonical'];
            $f = isset($sub[$key]) ? $sub[$key] : '';
            return $f !== '' && isset($all[$pt][$f]) ? trim((string) $all[$pt][$f]) : '';
        }
        return '';
    }
    public function seo_bridge_title($v) { $t = $this->agent_meta('_seoagent_meta_title');      return $t !== '' ? $t : $v; }
    public function seo_bridge_desc($v)  { $d = $this->agent_meta('_seoagent_meta_description'); return $d !== '' ? $d : $v; }
    public function seo_bridge_canon($v) { $c = $this->agent_meta('_seoagent_canonical');        return $c !== '' ? $c : $v; }

    /* ── WebP on-the-fly ─────────────────────────────────────────────────────
       Rewrites uploads image URLs (.jpg/.jpeg/.png) to .webp in the final HTML
       when (a) the browser sent Accept: image/webp and (b) the .webp file exists
       on disk. Catches <img src/srcset>, Elementor inline background-images, etc.
       — no page-content edits, fully reversible. */
    public function start_webp_buffer() {
        if (is_admin() || is_feed()) return;
        $accept = isset($_SERVER['HTTP_ACCEPT']) ? $_SERVER['HTTP_ACCEPT'] : '';
        if (strpos($accept, 'image/webp') === false) return;
        ob_start([$this, 'rewrite_webp']);
    }

    public function rewrite_webp($html) {
        if (!$html || strlen($html) < 50) return $html;
        $u = wp_get_upload_dir();
        $baseurl = $u['baseurl'];
        $basedir = $u['basedir'];
        if (!$baseurl || !$basedir) return $html;
        // Agent-supplied map: original image URL → uploaded WebP URL (the agent stores
        // the WebP as a separate media item, so it isn't a same-folder sibling).
        $map = get_option('seoagent_webp_map', []);
        if (!is_array($map)) $map = [];
        // Normalise map keys to scheme-relative for robust matching.
        $bareMap = [];
        foreach ($map as $orig => $webp) { $bareMap[preg_replace('#^https?:#', '', $orig)] = $webp; }
        // Scheme-relative uploads base (matches http://, https://, and //host/...).
        $bareBase = preg_replace('#^https?:#', '', $baseurl);
        $pattern  = '#(?:https?:)?' . preg_quote($bareBase, '#') . '[^"\'\s)]+?\.(?:jpe?g|png)#i';
        static $exists = [];
        $out = preg_replace_callback($pattern, function ($m) use ($basedir, $bareBase, $bareMap, &$exists) {
            $url  = $m[0];
            $bare = preg_replace('#^https?:#', '', $url);
            if (isset($bareMap[$bare])) return esc_url($bareMap[$bare]); // 1) explicit map (escaped: can't break out of the src attribute)
            $webpUrl = preg_replace('/\.(jpe?g|png)$/i', '.webp', $url);  // 2) same-folder sibling
            $path = str_replace($bareBase, $basedir, preg_replace('#^https?:#', '', $webpUrl));
            if (!isset($exists[$path])) $exists[$path] = @file_exists($path);
            return $exists[$path] ? $webpUrl : $url;
        }, $html);
        // preg_replace_callback returns null on a PCRE limit (backtrack/recursion) — on a
        // huge page that would blank the ENTIRE output. Fall back to the untouched HTML.
        return $out === null ? $html : $out;
    }

    /* ── Per-page JSON-LD schema ─────────────────────────────────────────────
       Stored in post meta; output as an extra ld+json block (search engines merge
       multiple blocks, so this coexists with Rank Math). */
    public function output_jsonld() {
        if (!is_singular()) return;
        $json = get_post_meta(get_the_ID(), '_seoagent_jsonld', true);
        if ($json) {
            // Prevent a literal </script> inside the JSON-LD from closing the block
            // (stored XSS). Inside a JSON string "<\/script" is an equivalent escape,
            // so structured-data parsers read the identical content.
            $json = str_ireplace('</script', '<\/script', (string) $json);
            echo "\n<script type=\"application/ld+json\" data-seoagent=\"1\">" . $json . "</script>\n";
        }
    }

    /* ── Site-wide custom CSS ───────────────────────────────────────────────── */
    public function output_css() {
        $css = (string) get_option('seoagent_custom_css', '');
        if ($css !== '') {
            // <style> is a raw-text element: the ONLY sequence that can break out of it
            // is a literal "</style". Neutralise just that (it never appears in valid CSS;
            // inside a CSS string "<\/style" is an equivalent escape, so nothing legit is
            // lost). wp_strip_all_tags() was WRONG here — it mangles legitimate '<'/'>' in
            // SVG data-URIs, content:"<", and child-combinator selectors.
            $css = str_ireplace('</style', '<\\/style', $css);
            echo "\n<style id=\"seoagent-css\">" . $css . "</style>\n";
        }
    }

    /* ── Accessibility JS — DOM repairs CSS cannot express ──────────────────
       Printed in the FOOTER so the DOM it repairs already exists. Same escaping
       rule as output_css: inside a raw-text <script>, only a literal "</script"
       can break out. Absent option = prints nothing (inert). */
    public function output_a11y_js() {
        $js = (string) get_option('seoagent_a11y_js', '');
        if ($js !== '') {
            $js = str_ireplace('</script', '<\\/script', $js);
            echo "\n<script id=\"seoagent-a11y\">" . $js . "</script>\n";
        }
    }

    /* ── UX beacon (RUM) loader — INERT BY DEFAULT ───────────────────────────
       Consent-gated real-user-monitoring loader. Config lives in the
       'seoagent_ux_beacon' option as a JSON string:
         {"armed":false,"key":"","endpoint":"","sample":0.05,"consent":{"mode":"required"}}
       INERT GUARANTEE: with the option absent or armed!==true (the default),
       this prints NOTHING — behaviour is identical to v1.8.0. Only when the
       agent explicitly arms it do we emit a tiny cross-origin async loader; the
       beacon script itself self-gates on the visitor's consent. */
    public function output_ux_beacon() {
        if (is_admin() || is_feed()) return;
        $raw = get_option('seoagent_ux_beacon', '');
        if ($raw === '' || $raw === false) return;
        $cfg = json_decode((string) $raw, true);
        if (!is_array($cfg) || ($cfg['armed'] ?? null) !== true) return;   // INERT unless explicitly armed
        $endpoint = isset($cfg['endpoint']) ? (string) $cfg['endpoint'] : '';
        if ($endpoint === '') return;
        $rum = [
            'key'      => isset($cfg['key']) ? (string) $cfg['key'] : '',
            'endpoint' => $endpoint,
            'sample'   => isset($cfg['sample']) ? $cfg['sample'] : 0.05,
            'consent'  => $cfg['consent'] ?? ['mode' => 'required'],
            'page'     => isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '',
        ];
        $src = esc_url(rtrim($endpoint, '/') . '/ux-beacon.js');
        echo "\n<script data-seoagent=\"ux-beacon\">window.__SENTINEL_RUM = " . wp_json_encode($rum) . ";</script>\n";
        echo "<script async src=\"" . $src . "\"></script>\n";
    }

    /* ── First-party consent banner — INERT BY DEFAULT ───────────────────────
       Config in the 'seoagent_consent_banner' option (JSON):
         {"enabled":false,"cookie":"seoagent_consent","text":"…","accept":"Accept",
          "decline":"Decline","policyUrl":"…","policyLabel":"Privacy Policy"}
       Prints NOTHING unless enabled===true. Opt-in: sets seoagent_consent=statistics
       only on Accept (=denied on Decline). Honours GPC/DNT (silently declines, never
       shows). Self-contained (no deps); the beacon then gates on the cookie. */
    public function output_consent_banner() {
        if (is_admin() || is_feed()) return;
        $raw = get_option('seoagent_consent_banner', '');
        if ($raw === '' || $raw === false) return;
        $cfg = json_decode((string) $raw, true);
        if (!is_array($cfg) || ($cfg['enabled'] ?? null) !== true) return;   // INERT unless enabled
        $cookie = isset($cfg['cookie']) ? preg_replace('/[^A-Za-z0-9_-]/', '', (string) $cfg['cookie']) : 'seoagent_consent';
        if ($cookie === '') { $cookie = 'seoagent_consent'; }
        $text    = isset($cfg['text'])    && $cfg['text']    !== '' ? (string) $cfg['text']    : 'We use privacy-friendly analytics to understand how this site is used and improve it. No personal data, session recording, or cross-site tracking.';
        $accept  = isset($cfg['accept'])  && $cfg['accept']  !== '' ? (string) $cfg['accept']  : 'Accept';
        $decline = isset($cfg['decline']) && $cfg['decline'] !== '' ? (string) $cfg['decline'] : 'Decline';
        $label   = isset($cfg['policyLabel']) && $cfg['policyLabel'] !== '' ? (string) $cfg['policyLabel'] : 'Privacy Policy';
        $policy  = isset($cfg['policyUrl']) ? esc_url((string) $cfg['policyUrl']) : '';
        ?>
<style id="seoagent-consent-css">
#seoagent-consent{position:fixed;left:16px;right:16px;bottom:16px;z-index:2147483646;max-width:560px;margin:0 auto;background:#fff;color:#1a1a1a;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.18);padding:18px 20px;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;display:none}
#seoagent-consent.on{display:block}
#seoagent-consent p{margin:0 0 14px}
#seoagent-consent a{color:#0a8f5b;text-decoration:underline}
#seoagent-consent .sa-row{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end;align-items:center}
#seoagent-consent button{cursor:pointer;border:0;border-radius:9px;padding:10px 18px;font-weight:600;font-size:13.5px;line-height:1}
#seoagent-consent .sa-acc{background:#0a8f5b;color:#fff}
#seoagent-consent .sa-dec{background:#ececec;color:#333}
@media (prefers-color-scheme:dark){#seoagent-consent{background:#1e1e1e;color:#eee}#seoagent-consent .sa-dec{background:#333;color:#ddd}}
</style>
<div id="seoagent-consent" role="dialog" aria-live="polite" aria-label="Privacy consent">
  <p><?php echo esc_html($text); ?><?php if ($policy) { ?> <a href="<?php echo $policy; ?>" rel="nofollow"><?php echo esc_html($label); ?></a><?php } ?></p>
  <div class="sa-row">
    <button type="button" class="sa-dec" id="seoagent-consent-dec"><?php echo esc_html($decline); ?></button>
    <button type="button" class="sa-acc" id="seoagent-consent-acc"><?php echo esc_html($accept); ?></button>
  </div>
</div>
<script data-seoagent="consent">
(function(){try{
  var NAME=<?php echo wp_json_encode($cookie); ?>;
  function get(n){var m=document.cookie.match('(?:^|; )'+n.replace(/([.*+?^${}()|[\]\\])/g,'\\$1')+'=([^;]*)');return m?m[1]:null;}
  function set(v){try{document.cookie=NAME+'='+v+';max-age=31536000;path=/;samesite=Lax'+(location.protocol==='https:'?';secure':'');}catch(e){}}
  var nav=navigator||{};
  if(nav.globalPrivacyControl===true||nav.doNotTrack==='1'||window.doNotTrack==='1'){ if(!get(NAME)){ set('denied'); } return; }
  if(get(NAME)){ return; }
  var el=document.getElementById('seoagent-consent'); if(!el){ return; }
  el.className='on';
  function close(v){ set(v); el.className=''; }
  // On Accept, re-execute any tracker scripts the server neutralised (type=text/plain).
  function activate(){ try{ var b=document.querySelectorAll('script[type="text/plain"][data-seoagent-blocked]'); for(var k=0;k<b.length;k++){ var o=b[k], s=document.createElement('script'); for(var j=0;j<o.attributes.length;j++){ var at=o.attributes[j]; if(at.name!=='type'&&at.name!=='data-seoagent-blocked'){ s.setAttribute(at.name, at.value); } } if(o.src){ s.src=o.src; } else { s.text=o.textContent||''; } o.parentNode.replaceChild(s,o); } }catch(e){} }
  var a=document.getElementById('seoagent-consent-acc'), d=document.getElementById('seoagent-consent-dec');
  if(a){ a.addEventListener('click',function(){ close('statistics'); activate(); }); }
  if(d){ d.addEventListener('click',function(){ close('denied'); }); }
}catch(e){}})();
</script>
        <?php
    }

    /* ── Consent-gated tracker blocker (first-party-banner sites only) ───────────
       When the first-party banner is enabled and the visitor hasn't granted statistics
       consent (seoagent_consent=statistics), neutralise known tracker <script> tags so
       they don't run until consent. Scoped to a known pattern set — failure mode is
       "not blocked", never a broken page. Complianz-managed sites don't enable our banner,
       so this never touches them. The banner's JS re-executes the blocked scripts on Accept. */
    public function start_consent_blocker() {
        if (is_admin() || is_feed()) return;
        $raw = get_option('seoagent_consent_banner', '');
        if ($raw === '' || $raw === false) return;                          // banner off → no blocking
        $cfg = json_decode((string) $raw, true);
        if (!is_array($cfg) || ($cfg['enabled'] ?? null) !== true) return;
        // Sanitize IDENTICALLY to output_consent_banner (line ~264) so the name we check
        // here matches the name the banner actually sets — otherwise a cookie name with
        // any special char would never match and trackers would stay blocked post-consent.
        $cookie = isset($cfg['cookie']) ? preg_replace('/[^A-Za-z0-9_-]/', '', (string) $cfg['cookie']) : 'seoagent_consent';
        if ($cookie === '') { $cookie = 'seoagent_consent'; }
        if (isset($_COOKIE[$cookie]) && $_COOKIE[$cookie] === 'statistics') return;   // consent granted → allow
        ob_start([$this, 'block_trackers']);
    }
    public function block_trackers($html) {
        if (!is_string($html) || $html === '') return $html;
        $pat = '(static\.hotjar\.com|hotjar|googletagmanager\.com|google-analytics\.com|connect\.facebook\.net|clarity\.ms)';
        $out = preg_replace_callback('#<script\b([^>]*)>(.*?)</script>#is', function ($m) use ($pat) {
            if (stripos($m[1], 'data-seoagent') !== false) return $m[0];    // never touch our own scripts
            if (!preg_match('#' . $pat . '#i', $m[0])) return $m[0];
            $attrs = preg_replace('#\stype\s*=\s*("[^"]*"|\'[^\']*\'|\S+)#i', '', $m[1]);
            return '<script' . $attrs . ' type="text/plain" data-seoagent-blocked="1">' . $m[2] . '</script>';
        }, $html);
        // Null on a PCRE limit would blank the whole page — fall back to untouched HTML.
        return $out === null ? $html : $out;
    }

    /* Mark 404 responses so the beacon (and crawlers) can detect soft/hard 404s. */
    public function output_404_marker() {
        if (is_404()) echo "\n<meta name=\"sentinel-404\" content=\"1\">\n";
    }

    /* Clear page caches so applied changes show immediately (not on cache expiry). */
    private function purge() {
        if (function_exists('rocket_clean_domain')) rocket_clean_domain();
        if (function_exists('rocket_clean_minify')) rocket_clean_minify();
        if (function_exists('w3tc_flush_all')) w3tc_flush_all();
        /* LiteSpeed comes in two flavours and we need both. The LSCWP PLUGIN listens on
           this action (unconditional do_action — harmless when nothing is listening; the
           old has_action() guard silently did nothing). Hostinger instead runs LSCache at
           the SERVER level with no plugin, where the only way to purge from PHP is this
           response header — verified on goodfor.app, whose cached pages survived a full
           purge-all and kept serving a <head> built before the upgrade. */
        do_action('litespeed_purge_all');
        if (!headers_sent()) @header('X-LiteSpeed-Purge: *');
        if (function_exists('wp_cache_flush')) wp_cache_flush();
    }

    /* ── REST: let the agent store schema / CSS ─────────────────────────────── */
    public function routes() {
        $perm = function () { return current_user_can('edit_posts'); };
        // Site-wide-effect endpoints (global <script>/<style>, site options, bulk
        // rewrites) require full admin — the SAME bar as /self-update. A Contributor
        // or Author holding only 'edit_posts' must never inject site-wide JS/CSS.
        $permAdmin = function () { return current_user_can('manage_options'); };

        /* Meta for a post-type ARCHIVE, which has no post to attach meta to. Stored
           per post type in one option and served by agent_meta()/the bridge filters.
           Site option → manage_options, same bar as the other option writers. */
        register_rest_route('seoagent/v1', '/archive-meta', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $p  = $req->get_json_params();
                $pt = isset($p['post_type']) ? sanitize_key($p['post_type']) : '';
                if ($pt === '') return new WP_Error('bad_request', 'post_type required', ['status' => 400]);
                if (!post_type_exists($pt)) return new WP_Error('bad_request', 'unknown post type: ' . $pt, ['status' => 400]);
                $all = get_option('seoagent_archive_meta', []);
                if (!is_array($all)) $all = [];
                $cur = isset($all[$pt]) && is_array($all[$pt]) ? $all[$pt] : [];
                foreach (['title', 'description'] as $f) {
                    if (isset($p[$f])) $cur[$f] = sanitize_text_field((string) $p[$f]);
                }
                if (isset($p['canonical'])) $cur['canonical'] = esc_url_raw((string) $p['canonical']);
                $all[$pt] = $cur;
                update_option('seoagent_archive_meta', $all, false);
                $this->purge();
                // Read back so the caller can verify, exactly like a meta write.
                $back = get_option('seoagent_archive_meta', []);
                return ['ok' => true, 'post_type' => $pt, 'stored' => isset($back[$pt]) ? $back[$pt] : null,
                        'url' => get_post_type_archive_link($pt)];
            },
        ]);

        register_rest_route('seoagent/v1', '/schema', [
            'methods'  => 'POST',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $id = (int) ($p['post_id'] ?? 0);
                if (!$id) return new WP_Error('no_id', 'post_id required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);
                $jsonld = $p['jsonld'] ?? '';
                if ($jsonld === '' || $jsonld === null) {
                    delete_post_meta($id, '_seoagent_jsonld');
                } else {
                    $val = is_array($jsonld) ? wp_json_encode($jsonld) : (string) $jsonld;
                    update_post_meta($id, '_seoagent_jsonld', wp_slash($val));
                }
                $this->purge();
                return ['ok' => true, 'post_id' => $id];
            },
        ]);

        register_rest_route('seoagent/v1', '/css', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                update_option('seoagent_custom_css', (string) ($p['css'] ?? ''));
                $this->purge();
                return ['ok' => true, 'bytes' => strlen((string) ($p['css'] ?? ''))];
            },
        ]);

        // Accessibility JS — the DOM-level counterpart to /css. Several WCAG failures
        // (missing skip link, unnamed links, unlabeled inputs, missing <main> landmark,
        // prohibited ARIA on role-less nodes) cannot be expressed in CSS at all, so they
        // were stranded as "needs manual action" forever. This stores a generated,
        // idempotent script that repairs them in the DOM at load.
        register_rest_route('seoagent/v1', '/a11y-js', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                update_option('seoagent_a11y_js', (string) ($p['js'] ?? ''));
                $this->purge();
                return ['ok' => true, 'bytes' => strlen((string) ($p['js'] ?? ''))];
            },
        ]);
        register_rest_route('seoagent/v1', '/a11y-js', [
            'methods'  => 'GET',
            'permission_callback' => $permAdmin,
            'callback' => function () {
                $js = (string) get_option('seoagent_a11y_js', '');
                return ['ok' => true, 'bytes' => strlen($js), 'js' => $js];
            },
        ]);

        // UX beacon (RUM) config — stores the JSON config that arms/disarms the
        // consent-gated loader (output_ux_beacon). Default absent = INERT.
        register_rest_route('seoagent/v1', '/set-ux-beacon', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $cfg = $req->get_json_params()['config'] ?? null;
                if ($cfg === null) return new WP_Error('bad', 'config required', ['status' => 400]);
                update_option('seoagent_ux_beacon', wp_json_encode($cfg));
                $this->purge();
                return ['ok' => true, 'armed' => !empty($cfg['armed'])];
            },
        ]);

        // First-party consent banner config (output_consent_banner). Absent = INERT.
        register_rest_route('seoagent/v1', '/set-consent-banner', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $cfg = $req->get_json_params()['config'] ?? null;
                if ($cfg === null) return new WP_Error('bad', 'config required', ['status' => 400]);
                update_option('seoagent_consent_banner', wp_json_encode($cfg));
                $this->purge();
                return ['ok' => true, 'enabled' => !empty($cfg['enabled'])];
            },
        ]);

        // Store/merge original-URL → WebP-URL mappings (set by the optimizer).
        register_rest_route('seoagent/v1', '/webp-map', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,   // site-wide effect (swaps every image URL) → admin only, like /css
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $incoming = isset($p['map']) && is_array($p['map']) ? $p['map'] : [];
                if (!empty($p['reset'])) { $map = []; } else { $map = get_option('seoagent_webp_map', []); if (!is_array($map)) $map = []; }
                foreach ($incoming as $orig => $webp) { if ($orig && $webp) $map[$orig] = $webp; }
                // Cap to avoid unbounded growth.
                if (count($map) > 5000) $map = array_slice($map, -5000, null, true);
                update_option('seoagent_webp_map', $map, false);
                $this->purge();
                return ['ok' => true, 'count' => count($map)];
            },
        ]);

        // Insert an internal/external link into a page — handles BOTH standard
        // post_content AND Elementor's _elementor_data (which lives outside the
        // standard field), then clears Elementor's CSS cache so it renders live.
        register_rest_route('seoagent/v1', '/insert-link', [
            'methods'  => 'POST',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $id = (int) ($p['post_id'] ?? 0);
                $anchor = trim((string) ($p['anchor'] ?? ''));
                $href = trim((string) ($p['target_url'] ?? ''));
                if (!$id || $anchor === '' || $href === '') return new WP_Error('bad', 'post_id, anchor, target_url required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);

                // CRITICAL: an Elementor page RENDERS from _elementor_data, not
                // post_content (which is just a hidden fallback copy). So if the page
                // has Elementor data, edit THAT — editing post_content would "verify"
                // but never appear on the live page.
                $data = get_post_meta($id, '_elementor_data', true);
                if (!empty($data)) {
                    $arr = is_string($data) ? json_decode($data, true) : $data;
                    if (is_array($arr)) {
                        $done = false; $exists = false;
                        seoagent_walk_elementor($arr, $anchor, $href, $done, $exists);
                        if ($done) {
                            update_post_meta($id, '_elementor_data', wp_slash(wp_json_encode($arr)));
                            delete_post_meta($id, '_elementor_css');
                            if (class_exists('\\Elementor\\Plugin')) { try { \Elementor\Plugin::$instance->files_manager->clear_cache(); } catch (\Throwable $e) {} }
                            $this->purge();
                            return ['ok' => true, 'mode' => 'elementor', 'post_id' => $id];
                        }
                        // Anchor present but already inside a link → idempotent success (not a failure).
                        if ($exists) return ['ok' => true, 'mode' => 'exists', 'post_id' => $id];
                    }
                    return ['ok' => false, 'mode' => 'not_found', 'reason' => 'Anchor text not found in this page’s Elementor widgets (it may be in a button/linked element, or a global header/footer).'];
                }
                // Classic / Gutenberg page → post_content is what renders.
                $post = get_post($id);
                if ($post && trim((string) $post->post_content) !== '') {
                    list($nc, $changed, $why) = seoagent_insert_into_html($post->post_content, $anchor, $href);
                    // wp_slash: wp_update_post unslashes its input, so raw HTML with
                    // backslashes (inline JSON/CSS) was being silently corrupted.
                    if ($changed) { wp_update_post(wp_slash(['ID' => $id, 'post_content' => $nc])); $this->purge(); return ['ok' => true, 'mode' => 'content', 'post_id' => $id]; }
                    if ($why === 'exists') return ['ok' => true, 'mode' => 'exists', 'post_id' => $id];
                }
                return ['ok' => false, 'mode' => 'not_found', 'reason' => 'Anchor text not found in the page content.'];
            },
        ]);

        // TARGETED Elementor content edit — the SAFE way to push a rewrite to an
        // Elementor page: `list:true` returns the page's text widgets (id + preview +
        // char count) so the caller can pick the article body; otherwise it REPLACES a
        // single widget's content by id, backing up the whole _elementor_data first so
        // the edit is one-click reversible. Never overwrites post_content, so the layout
        // (columns/sidebar) is untouched.
        register_rest_route('seoagent/v1', '/elementor-content', [
            'methods'  => 'POST',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $id = (int) ($p['post_id'] ?? 0);
                if (!$id) return new WP_Error('bad', 'post_id required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);
                $data = get_post_meta($id, '_elementor_data', true);
                if (empty($data)) return ['ok' => true, 'elementor' => false, 'reason' => 'This page is not built with Elementor.'];
                $arr = is_string($data) ? json_decode($data, true) : $data;
                if (!is_array($arr)) return ['ok' => false, 'reason' => 'Could not parse _elementor_data.'];
                if (!empty($p['list'])) {
                    $widgets = []; seoagent_collect_text_widgets($arr, $widgets);
                    return ['ok' => true, 'elementor' => true, 'post_id' => $id, 'widgets' => $widgets];
                }
                $wid = (string) ($p['widget_id'] ?? '');
                $html = (string) ($p['html'] ?? '');
                if ($wid === '' || strlen(trim($html)) < 20) return new WP_Error('bad', 'widget_id + html required', ['status' => 400]);
                $done = false; seoagent_replace_widget($arr, $wid, $html, $done);
                if (!$done) return ['ok' => false, 'reason' => 'Widget id not found on this page.'];
                update_post_meta($id, '_seoagent_content_backup', wp_slash(is_string($data) ? $data : wp_json_encode($data)));  // backup BEFORE write → one-click undo
                update_post_meta($id, '_elementor_data', wp_slash(wp_json_encode($arr)));
                delete_post_meta($id, '_elementor_css');
                if (class_exists('\\Elementor\\Plugin')) { try { \Elementor\Plugin::$instance->files_manager->clear_cache(); } catch (\Throwable $e) {} }
                wp_update_post(['ID' => $id]);   // bump modified date
                $this->purge();
                return ['ok' => true, 'mode' => 'elementor', 'post_id' => $id, 'widget_id' => $wid, 'backed_up' => true];
            },
        ]);

        // Undo the last /elementor-content replace — restore the backed-up _elementor_data.
        register_rest_route('seoagent/v1', '/elementor-restore', [
            'methods'  => 'POST',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $id = (int) ($p['post_id'] ?? 0);
                if (!$id) return new WP_Error('bad', 'post_id required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);
                $bak = get_post_meta($id, '_seoagent_content_backup', true);
                if (empty($bak)) return ['ok' => false, 'reason' => 'No Elementor backup to restore for this page.'];
                update_post_meta($id, '_elementor_data', wp_slash(is_string($bak) ? $bak : wp_json_encode($bak)));
                delete_post_meta($id, '_elementor_css');
                delete_post_meta($id, '_seoagent_content_backup');
                if (class_exists('\\Elementor\\Plugin')) { try { \Elementor\Plugin::$instance->files_manager->clear_cache(); } catch (\Throwable $e) {} }
                wp_update_post(['ID' => $id]);
                $this->purge();
                return ['ok' => true, 'restored' => true, 'post_id' => $id];
            },
        ]);

        // Content-decay REFRESH: prepend (or replace, or remove) a marked
        // "freshness" block at the TOP of the page. Elementor-aware — on a builder
        // page it inserts an HTML widget as the first section (which actually
        // renders), exactly like /insert-link edits _elementor_data not post_content.
        register_rest_route('seoagent/v1', '/refresh-block', [
            'methods'  => 'POST',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $p = $req->get_json_params();
                $id = (int) ($p['post_id'] ?? 0);
                if (!$id) return new WP_Error('bad', 'post_id required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);
                $open = (string) ($p['open'] ?? '<!--seoagent-refresh-->');
                $close = (string) ($p['close'] ?? '<!--/seoagent-refresh-->');
                $remove = !empty($p['remove']);
                $marked = $open . "\n" . ((string) ($p['block_html'] ?? '')) . "\n" . $close;
                $re = '#<!--seoagent-refresh-->.*?<!--/seoagent-refresh-->\s*#s';

                // Elementor page → edit _elementor_data (that's what renders).
                $data = get_post_meta($id, '_elementor_data', true);
                if (!empty($data)) {
                    $arr = is_string($data) ? json_decode($data, true) : $data;
                    if (!is_array($arr)) $arr = [];
                    $before = count($arr);
                    // Drop any prior refresh section (makes apply idempotent + powers undo).
                    $arr = array_values(array_filter($arr, function ($el) { return strpos(wp_json_encode($el), 'seoagent-refresh') === false; }));
                    $replaced = count($arr) !== $before;
                    if (!$remove) array_unshift($arr, seoagent_refresh_section($marked));
                    if ($replaced || !$remove) {   // write only when something actually changed (purge-safe no-op otherwise)
                        update_post_meta($id, '_elementor_data', wp_slash(wp_json_encode($arr)));
                        delete_post_meta($id, '_elementor_css');
                        if (class_exists('\\Elementor\\Plugin')) { try { \Elementor\Plugin::$instance->files_manager->clear_cache(); } catch (\Throwable $e) {} }
                    }
                    if (!empty($p['touch'])) wp_update_post(['ID' => $id]);   // bump modified date (quiet refresh)
                    if ($replaced || !$remove || !empty($p['touch'])) $this->purge();
                    return ['ok' => true, 'mode' => 'elementor', 'post_id' => $id, 'replaced' => $replaced, 'removed' => $remove];
                }
                // Classic / Gutenberg → post_content is what renders.
                $post = get_post($id);
                $content = $post ? (string) $post->post_content : '';
                $had = (bool) preg_match($re, $content);
                $content = preg_replace($re, '', $content);
                if (!$remove) $content = $marked . "\n" . $content;
                if ($had || !$remove) { wp_update_post(wp_slash(['ID' => $id, 'post_content' => $content])); }   // write only on change (wp_slash: core unslashes input)
                elseif (!empty($p['touch'])) { wp_update_post(['ID' => $id]); }                        // else bump modified if asked
                if ($had || !$remove || !empty($p['touch'])) $this->purge();
                return ['ok' => true, 'mode' => 'content', 'post_id' => $id, 'replaced' => $had, 'removed' => $remove];
            },
        ]);

        // Site-wide purge of legacy freshness blocks — one DB pass (fast; no per-page HTTP).
        // Finds classic blocks (post_content) + Elementor blocks (_elementor_data) via LIKE
        // and strips them. Touches ONLY pages that actually have a block.
        register_rest_route('seoagent/v1', '/refresh-blocks-purge', [
            'methods'  => 'POST',
            'permission_callback' => $permAdmin,
            'callback' => function () {
                global $wpdb;
                $removed = 0;
                $re = '#<!--seoagent-refresh-->.*?<!--/seoagent-refresh-->\s*#s';
                // Classic / Gutenberg: marker lives in post_content.
                $ids = $wpdb->get_col("SELECT ID FROM {$wpdb->posts} WHERE post_status IN ('publish','draft','private','pending') AND post_content LIKE '%seoagent-refresh%'");
                foreach ($ids as $id) {
                    $c = (string) get_post_field('post_content', (int) $id);
                    $nc = preg_replace($re, '', $c);
                    if ($nc !== $c) { wp_update_post(['ID' => (int) $id, 'post_content' => $nc]); $removed++; }
                }
                // Elementor: marker lives in the _elementor_data meta.
                $eids = $wpdb->get_col("SELECT post_id FROM {$wpdb->postmeta} WHERE meta_key = '_elementor_data' AND meta_value LIKE '%seoagent-refresh%'");
                foreach ($eids as $id) {
                    $data = get_post_meta((int) $id, '_elementor_data', true);
                    $arr = is_string($data) ? json_decode($data, true) : $data;
                    if (!is_array($arr)) continue;
                    $before = count($arr);
                    $arr = array_values(array_filter($arr, function ($el) { return strpos(wp_json_encode($el), 'seoagent-refresh') === false; }));
                    if (count($arr) !== $before) { update_post_meta((int) $id, '_elementor_data', wp_slash(wp_json_encode($arr))); delete_post_meta((int) $id, '_elementor_css'); $removed++; }
                }
                if ($removed && class_exists('\\Elementor\\Plugin')) { try { \Elementor\Plugin::$instance->files_manager->clear_cache(); } catch (\Throwable $e) {} }
                if ($removed) $this->purge();
                return ['ok' => true, 'removed' => $removed, 'classic_found' => count($ids), 'elementor_found' => count($eids)];
            },
        ]);

        // Return a page's EDITABLE text (post_content + Elementor widget text) so
        // the agent only suggests link anchors that actually live in this page's
        // own content — not in global nav/footer/CTA blocks it can't edit.
        register_rest_route('seoagent/v1', '/page-text', [
            'methods'  => 'GET',
            'permission_callback' => $perm,
            'callback' => function ($req) {
                $id = (int) $req->get_param('post_id');
                if (!$id) return new WP_Error('no_id', 'post_id required', ['status' => 400]);
                if (!current_user_can('edit_post', $id)) return new WP_Error('forbidden', 'not allowed to edit this post', ['status' => 403]);
                // "units" = the individual linkable text segments at the SAME granularity
                // the inserter works (per field, per non-anchor text run). The agent must
                // validate an anchor against a SINGLE unit, so a suggestion shown can
                // always be inserted (no validate-pass/insert-fail).
                // Match the inserter: Elementor pages render from _elementor_data, so
                // collect units from there; classic pages from post_content.
                $units = [];
                $data = get_post_meta($id, '_elementor_data', true);
                if (!empty($data)) { $arr = is_string($data) ? json_decode($data, true) : $data; if (is_array($arr)) seoagent_collect_units($arr, $units); }
                else { $post = get_post($id); if ($post && trim((string) $post->post_content) !== '') seoagent_text_units($post->post_content, $units); }
                $units = array_values(array_unique(array_filter($units)));
                return ['ok' => true, 'post_id' => $id, 'builder' => ($data ? 'elementor' : 'classic'), 'text' => implode(' ', $units), 'units' => $units];
            },
        ]);

        // GEO: publish llms.txt content (served at /llms.txt by serve_llms_txt).
        register_rest_route('seoagent/v1', '/publish-llms-txt', [
            'methods' => 'POST', 'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $content = (string) ($req->get_json_params()['content'] ?? '');
                update_option('seoagent_llms_txt', $content);
                $this->purge();
                return ['ok' => true, 'bytes' => strlen($content)];
            },
        ]);

        // GEO: publish AI-bot robots directives (merged into robots.txt by append_ai_robots).
        register_rest_route('seoagent/v1', '/publish-ai-robots', [
            'methods' => 'POST', 'permission_callback' => $permAdmin,
            'callback' => function ($req) {
                $content = (string) ($req->get_json_params()['content'] ?? '');
                update_option('seoagent_ai_robots', $content);
                $this->purge();
                return ['ok' => true, 'bytes' => strlen($content), 'physicalRobots' => file_exists(ABSPATH . 'robots.txt')];
            },
        ]);

        // IndexNow (Bing, Yandex, Seznam, Naver…): return this site's key, creating it on the
        // first call. Search engines check the key at /<key>.txt (served by serve_llms_txt)
        // before they accept the URLs Sentinel submits for this host.
        register_rest_route('seoagent/v1', '/indexnow-key', [
            'methods' => 'POST', 'permission_callback' => $permAdmin,
            'callback' => function () {
                $k = (string) get_option('seoagent_indexnow_key', '');
                if (!preg_match('/^[a-f0-9]{32}$/', $k)) {
                    $k = bin2hex(random_bytes(16));
                    update_option('seoagent_indexnow_key', $k, false);
                    $this->purge();
                }
                return ['ok' => true, 'key' => $k, 'keyLocation' => home_url('/' . $k . '.txt')];
            },
        ]);

        register_rest_route('seoagent/v1', '/optimize-selftest', [
            'methods'  => 'GET',
            'permission_callback' => $perm,
            'callback' => function () {
                $uxRaw = get_option('seoagent_ux_beacon', '');
                $uxCfg = ($uxRaw !== '' && $uxRaw !== false) ? json_decode((string) $uxRaw, true) : null;
                $uxArmed = is_array($uxCfg) && (($uxCfg['armed'] ?? null) === true);
                $cbRaw = get_option('seoagent_consent_banner', '');
                $cbCfg = ($cbRaw !== '' && $cbRaw !== false) ? json_decode((string) $cbRaw, true) : null;
                $cbOn = is_array($cbCfg) && (($cbCfg['enabled'] ?? null) === true);
                return ['ok' => true, 'features' => ['webp_on_the_fly', 'jsonld', 'custom_css', 'insert_link', 'page_text', 'refresh_block', 'repeater_widgets', 'entity_tolerant_insert', 'multi_anchor_targets', 'meta_render', 'geo_publish', 'ux_beacon', 'consent_banner', 'self_update', 'tracker_block', 'indexnow'], 'version' => self::VERSION, 'seo_plugin_owns_head' => $this->seo_plugin_owns_head(), 'ux_beacon_armed' => $uxArmed, 'consent_banner_enabled' => $cbOn];
            },
        ]);

        // SELF-UPDATE — replace this mu-plugin with a newer version pushed by the
        // authenticated backend. Hardened: ADMIN-ONLY; the code travels in the request
        // body (never fetched from a request-supplied URL); sha256 + header/class/size
        // checks; downgrade blocked; backup + loopback health-check + auto-rollback so a
        // bad file can't brick the site (on hosts where loopback is blocked it fails safe,
        // staying on the current version).
        register_rest_route('seoagent/v1', '/self-update', [
            'methods'  => 'POST',
            'permission_callback' => function () { return current_user_can('manage_options'); },
            'callback' => function ($req) {
                $p    = $req->get_json_params();
                $code = isset($p['code']) ? (string) $p['code'] : '';
                $ver  = isset($p['version']) ? (string) $p['version'] : '';
                $hash = isset($p['sha256']) ? strtolower((string) $p['sha256']) : '';
                if (strlen($code) < 5000) return new WP_Error('bad', 'code missing or too small', ['status' => 400]);
                if (hash('sha256', $code) !== $hash) return new WP_Error('hash', 'sha256 mismatch', ['status' => 400]);
                if (strpos($code, '<?php') !== 0) return new WP_Error('bad', 'not a PHP file', ['status' => 400]);
                if (strpos($code, 'Plugin Name: SEO Agent') === false || strpos($code, 'class SEO_Agent_Optimize') === false) return new WP_Error('bad', 'not the SEO Agent plugin', ['status' => 400]);
                if ($ver === '' || version_compare($ver, self::VERSION, '<')) return new WP_Error('ver', 'refusing downgrade (' . $ver . ' < ' . self::VERSION . ')', ['status' => 400]);
                $file = __FILE__;
                if (!is_writable($file)) return new WP_Error('perm', 'plugin file not writable on this host — update manually', ['status' => 500]);
                $current = @file_get_contents($file);
                if ($current === false) return new WP_Error('read', 'could not read current plugin', ['status' => 500]);
                if (@file_put_contents($file, $code) === false) return new WP_Error('write', 'write failed', ['status' => 500]);
                // Invalidate any cached OPcache bytecode for this file so the loopback below
                // actually loads the NEW code. Without this, an OPcache host serves the STALE
                // cached version to the health-check — a broken update would PASS, then brick
                // the site when OPcache later revalidates. This makes the anti-brick real.
                if (function_exists('opcache_invalidate')) { @opcache_invalidate($file, true); }
                // Loopback: a FRESH request loads the NEW code. THIS request still runs the
                // OLD code in memory, so if the new file fatals we restore the backup here.
                $resp = wp_remote_get(add_query_arg('seoagent_uphc', (string) time(), home_url('/')), ['timeout' => 15, 'redirection' => 1, 'sslverify' => false, 'headers' => ['Cache-Control' => 'no-cache']]);
                $rc = is_wp_error($resp) ? 0 : (int) wp_remote_retrieve_response_code($resp);
                if ($rc <= 0 || $rc >= 500) {
                    @file_put_contents($file, $current);   // ROLLBACK — new version unhealthy
                    if (function_exists('opcache_invalidate')) { @opcache_invalidate($file, true); }   // drop the bad bytecode too
                    return new WP_Error('health', 'new version failed health-check (HTTP ' . $rc . ') — rolled back to ' . self::VERSION, ['status' => 500]);
                }
                // A cached page keeps serving head markup built by the OLD version, so a
                // successful upgrade looks like it did nothing until the cache expires.
                $this->purge();
                return ['ok' => true, 'updated_to' => $ver, 'health' => $rc];
            },
        ]);
    }
}

/* ── link-insertion helpers (used by /insert-link) ───────────────────────────
   Insert <a href> at the first PLAIN-TEXT occurrence of $anchor — never nesting
   inside an existing <a> and never if the target is already linked. */
// Build the anchor match pattern: whitespace/&nbsp;-tolerant, entity-tolerant
// (so a decoded anchor "R&D" matches raw "R&amp;D"), boundary via lookaround so a
// WHOLE-field anchor (heading/CTA at end-of-string) still matches.
// Build a top-level Elementor section holding a single HTML widget — used to
// render the content-decay "freshness" block on builder pages. IDs are random
// 7-char hex (Elementor's convention); settings={} so it inherits the theme.
function seoagent_refresh_section($html) {
    $rid = function () { return substr(md5(uniqid('', true)), 0, 7); };
    return [
        'id' => $rid(), 'elType' => 'section', 'settings' => new stdClass(), 'isInner' => false,
        'elements' => [[
            'id' => $rid(), 'elType' => 'column', 'isInner' => false,
            'settings' => ['_column_size' => 100, '_inline_size' => null],
            'elements' => [[
                'id' => $rid(), 'elType' => 'widget', 'widgetType' => 'html',
                'settings' => ['html' => $html], 'elements' => [],
            ]],
        ]],
    ];
}

function seoagent_anchor_regex($anchor) {
    $q = preg_quote($anchor, '/');
    // Whitespace token tolerates ASCII space, &nbsp; (raw entity or decoded U+00A0),
    // and typographic spaces (en/em/narrow/ideographic) — PHP \s under /u is ASCII-only,
    // so list them explicitly. Keeps the inserter matching what page-text decoded.
    $q = str_replace(' ', '(?:[\\s\\x{00a0}\\x{2000}-\\x{200a}\\x{202f}\\x{205f}\\x{3000}]|&nbsp;|&#0*160;)+', $q);
    $q = str_replace('&', '(?:&|&amp;)', $q);            // must run BEFORE the entity tokens below
    $q = str_replace('"', '(?:"|&quot;|&#0*34;)', $q);
    $q = str_replace("'", "(?:'|&#0*39;|&apos;|&#x27;)", $q);
    return '/(^|[^\\p{L}\\p{N}])(' . $q . ')(?![\\p{L}\\p{N}])/iu';
}

function seoagent_insert_into_html($html, $anchor, $href) {
    if ($html === null || $html === '') return [$html, false, 'empty'];
    $eh = esc_url($href);
    $parts = preg_split('/(<a\b[^>]*>.*?<\/a>|<[^>]+>)/is', $html, -1, PREG_SPLIT_DELIM_CAPTURE);
    if (!$parts) return [$html, false, 'not_found'];
    $re = seoagent_anchor_regex($anchor);
    $enc = function ($s) { return str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], $s); };
    // Entity-tolerant "does this run contain the anchor?" (matches what page-text decodes).
    $matches = function ($s) use ($re) {
        if (preg_match($re, $s)) return true;
        $d = html_entity_decode($s, ENT_QUOTES | ENT_HTML5);
        return ($d !== $s && preg_match($re, $d)) ? 1 : 0;
    };
    // Insert at the first PLAIN-TEXT occurrence of the anchor. We intentionally do NOT
    // bail just because the TARGET url is already linked elsewhere in this field —
    // linking a DIFFERENT anchor to an already-linked page is valid and common (it's
    // why "peer-reviewed scientific research" and "trusted public health sources" can
    // BOTH point to /definitions/). We only report 'exists' (idempotent no-op) when the
    // ANCHOR ITSELF is already inside a link, so re-applying a done suggestion stays a
    // clean success instead of a misleading "not found" / "Add in editor".
    $depth = 0;                                          // never insert inside an (even unclosed) <a>
    $seenLinked = false;                                 // the anchor occurs, but already inside an <a>
    foreach ($parts as $i => $seg) {
        if ($seg === '') continue;
        if ($seg[0] === '<') {
            if (preg_match('/^<a\b/i', $seg)) {
                if (stripos($seg, '</a') === false) $depth++;          // unclosed <a> → following runs are linked
                elseif ($matches($seg)) $seenLinked = true;            // self-contained <a>…anchor…</a>
            } elseif (preg_match('/^<\/a\b/i', $seg) && $depth > 0) $depth--;
            continue;
        }
        if ($depth > 0) { if ($matches($seg)) $seenLinked = true; continue; }
        // FAST PATH: match the raw segment (preserves the original encoding exactly).
        if (preg_match($re, $seg)) {
            $parts[$i] = preg_replace_callback($re, function ($m) use ($eh) {
                return $m[1] . '<a href="' . $eh . '">' . $m[2] . '</a>';
            }, $seg, 1);
            return [implode('', $parts), true, ''];
        }
        // FALLBACK: the raw didn't match, but its DECODED form might — the SAME transform
        // seoagent_text_units() applies, so the inserter places EXACTLY what page-text
        // validated (typographic entities from AI/pasted content: en-dash &#8211;, smart
        // quote &#8217;, &hellip;…). Rebuild the run from the decoded form (HTML-significant
        // &<> re-encoded), which renders identically.
        $dec = html_entity_decode($seg, ENT_QUOTES | ENT_HTML5);
        $dec = str_replace("\xC2\xA0", ' ', $dec);
        if ($dec !== $seg && preg_match($re, $dec, $mm, PREG_OFFSET_CAPTURE)) {
            $aStart = $mm[2][1];           // byte offset of the anchor (boundary char stays in $before)
            $aText  = $mm[2][0];
            $before = substr($dec, 0, $aStart);
            $after  = substr($dec, $aStart + strlen($aText));
            $parts[$i] = $enc($before) . '<a href="' . $eh . '">' . $enc($aText) . '</a>' . $enc($after);
            return [implode('', $parts), true, ''];
        }
    }
    return [$html, false, $seenLinked ? 'exists' : 'not_found'];
}

// Split one HTML string into the decoded, linkable text units (mirrors the
// inserter exactly: per non-anchor text run, skipping content inside <a>), so
// page-text validation agrees with what /insert-link can do. NOTE: this decodes
// entities; the inserter (seoagent_insert_into_html) has a matching decoded
// fallback so a unit surfaced here is ALWAYS insertable — no validate/insert gap.
function seoagent_text_units($html, &$units) {
    if (!is_string($html) || $html === '') return;
    $parts = preg_split('/(<a\b[^>]*>.*?<\/a>|<[^>]+>)/is', $html, -1, PREG_SPLIT_DELIM_CAPTURE);
    if (!$parts) return;
    $depth = 0;
    foreach ($parts as $seg) {
        if ($seg === '') continue;
        if ($seg[0] === '<') {
            if (preg_match('/^<a\b/i', $seg) && stripos($seg, '</a') === false) $depth++;
            elseif (preg_match('/^<\/a\b/i', $seg) && $depth > 0) $depth--;
            continue;
        }
        if ($depth > 0) continue;
        $t = html_entity_decode(wp_strip_all_tags($seg), ENT_QUOTES | ENT_HTML5);
        $t = str_replace("\xC2\xA0", ' ', $t);
        $t = trim(preg_replace('/\s+/u', ' ', $t));
        if ($t !== '') $units[] = $t;
    }
}

// Text-bearing Elementor widget settings we may edit/scan (kept in ONE place so
// insertion and validation always agree). Includes repeater-item fields (icon-list
// 'text', tabs/accordion 'tab_title'/'tab_content') which v1.6.1 now reaches.
function seoagent_text_fields() {
    return ['editor', 'title', 'text', 'description', 'content', 'tab_content', 'tab_title', 'item_text',
            'item_description', 'description_text', 'title_text', 'heading_title', 'testimonial_content',
            'blockquote_content', 'alert_title', 'alert_description', 'caption'];
}
// A widget that is itself a link (button, or any widget with a link URL) — wrapping
// its text would create nested <a>, so we never insert into / suggest those.
function seoagent_widget_is_linked($el) {
    $wt = isset($el['widgetType']) ? $el['widgetType'] : '';
    if ($wt === 'button') return true;
    foreach (['link', 'button_link'] as $lk) {
        if (isset($el['settings'][$lk]['url']) && $el['settings'][$lk]['url'] !== '') return true;
    }
    return false;
}

/* Walk ONE widget's settings (incl. nested repeater arrays — icon-list, tabs,
   accordion, price-list…) and insert the link into the first text field (from
   seoagent_text_fields) that contains the anchor. Skips any sub-item that is
   itself a link (link.url set) to avoid nesting <a>. v1.6.1. */
function seoagent_walk_settings(&$settings, $anchor, $href, &$done, &$exists) {
    if ($done || !is_array($settings)) return;
    $fields = seoagent_text_fields();
    foreach ($settings as $k => &$v) {
        if ($done) return;
        if (is_string($v) && $v !== '' && in_array($k, $fields, true)) {
            list($nh, $changed, $why) = seoagent_insert_into_html($v, $anchor, $href);
            if ($changed) { $v = $nh; $done = true; return; }
            if ($why === 'exists') $exists = true;   // anchor already linked here → remember (idempotent)
        } elseif (is_array($v)) {
            if (isset($v['link']['url']) && $v['link']['url'] !== '') continue;   // linked repeater item → skip
            seoagent_walk_settings($v, $anchor, $href, $done, $exists);
        }
    }
    unset($v);
}
/* Same recursion, read-only: collect linkable text units. */
function seoagent_collect_settings_units($settings, &$units) {
    if (!is_array($settings)) return;
    $fields = seoagent_text_fields();
    foreach ($settings as $k => $v) {
        if (is_string($v) && $v !== '' && in_array($k, $fields, true)) seoagent_text_units($v, $units);
        elseif (is_array($v)) {
            if (isset($v['link']['url']) && $v['link']['url'] !== '') continue;
            seoagent_collect_settings_units($v, $units);
        }
    }
}

/* Recursively walk Elementor's element tree; insert the link into the first
   text-bearing widget setting (incl. repeater items) that contains the anchor. */
function seoagent_walk_elementor(&$els, $anchor, $href, &$done, &$exists) {
    if ($done || !is_array($els)) return;
    foreach ($els as &$el) {
        if ($done) return;
        if (!empty($el['settings']) && is_array($el['settings']) && !seoagent_widget_is_linked($el)) {
            seoagent_walk_settings($el['settings'], $anchor, $href, $done, $exists);
        }
        if (!$done && !empty($el['elements']) && is_array($el['elements'])) {
            seoagent_walk_elementor($el['elements'], $anchor, $href, $done, $exists);
        }
    }
}

/* Recursively collect the linkable text UNITS of Elementor widgets (same fields
   /insert-link edits, incl. repeater items, skipping linked widgets) so
   validation agrees exactly with insertion. */
function seoagent_collect_units($els, &$units) {
    if (!is_array($els)) return;
    foreach ($els as $el) {
        if (!empty($el['settings']) && is_array($el['settings']) && !seoagent_widget_is_linked($el)) {
            seoagent_collect_settings_units($el['settings'], $units);
        }
        if (!empty($el['elements']) && is_array($el['elements'])) seoagent_collect_units($el['elements'], $units);
    }
}

/* Collect the editable TEXT widgets of an Elementor tree (text-editor → settings.editor,
   text → settings.text) with a plain-text preview + length, so the caller can pick the
   article-body widget (usually the largest). Recurses sections/columns/inner. */
function seoagent_collect_text_widgets($els, &$out) {
    if (!is_array($els)) return;
    foreach ($els as $el) {
        $wt = isset($el['widgetType']) ? $el['widgetType'] : '';
        $s = isset($el['settings']) && is_array($el['settings']) ? $el['settings'] : [];
        $field = ($wt === 'text-editor' && isset($s['editor'])) ? 'editor' : (($wt === 'text' && isset($s['text'])) ? 'text' : '');
        if ($field !== '') {
            $txt = trim(wp_strip_all_tags((string) $s[$field]));
            if ($txt !== '') $out[] = ['id' => (string) (isset($el['id']) ? $el['id'] : ''), 'type' => $wt, 'chars' => strlen($txt), 'preview' => function_exists('mb_substr') ? mb_substr($txt, 0, 140) : substr($txt, 0, 140)];
        }
        if (!empty($el['elements']) && is_array($el['elements'])) seoagent_collect_text_widgets($el['elements'], $out);
    }
}

/* Replace ONE Elementor widget's content (by id) with new HTML — text-editor→editor,
   text→text. Mutates $els in place; sets $done when the id is found + replaced. */
function seoagent_replace_widget(&$els, $wid, $html, &$done) {
    if ($done || !is_array($els)) return;
    foreach ($els as &$el) {
        if ($done) return;
        if ((isset($el['id']) ? (string) $el['id'] : '') === $wid) {
            $wt = isset($el['widgetType']) ? $el['widgetType'] : '';
            if ($wt === 'text' && isset($el['settings']['text'])) { $el['settings']['text'] = $html; $done = true; return; }
            if (!isset($el['settings']) || !is_array($el['settings'])) $el['settings'] = [];
            $el['settings']['editor'] = $html; $done = true; return;   // default: text-editor
        }
        if (!empty($el['elements']) && is_array($el['elements'])) seoagent_replace_widget($el['elements'], $wid, $html, $done);
    }
}

new SEO_Agent_Optimize();
