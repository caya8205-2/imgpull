import fs from 'node:fs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const MOBILE_UA =
  'Instagram 312.0.0.34.111 (iPhone15,2; iOS 17_0; en_US; en; scale=3.00; 1179x2556; 547109063)';

const IG_HOSTS = ['instagram.com', 'www.instagram.com', 'ig.me'];
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function isInstagramUrl(url) {
  try {
    const { hostname } = new URL(url);
    return IG_HOSTS.includes(hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function extractShortcode(url) {
  try {
    const { pathname } = new URL(url);
    // /p/<code>/, /reel/<code>/, /reels/<code>/, /tv/<code>/
    const m = pathname.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    if (m) return m[2];
    return null;
  } catch {
    return null;
  }
}

export function isInstagramPostUrl(url) {
  return isInstagramUrl(url) && extractShortcode(url) !== null;
}

export function shortcodeToMediaId(shortcode) {
  // Private/collab shortcodes append a 28-char access key after the encoded media ID
  const code = shortcode.length > 28 ? shortcode.slice(0, -28) : shortcode;
  let id = 0n;
  for (let i = 0; i < code.length; i += 1) {
    const idx = BASE64_ALPHABET.indexOf(code[i]);
    if (idx === -1) break;
    id = id * 64n + BigInt(idx);
  }
  return id.toString();
}

/**
 * Parse a Netscape-format cookie file or raw cookie string
 */
export function parseNetscapeCookies(filePathOrString) {
  if (!filePathOrString) return '';
  let content = filePathOrString;
  if (!filePathOrString.includes('\n') && !filePathOrString.includes(';') && fs.existsSync(filePathOrString)) {
    content = fs.readFileSync(filePathOrString, 'utf8');
  }

  const lines = content.split(/\n/);
  const cookieMap = new Map();
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;

    // Netscape exports prefix HttpOnly cookies (including Instagram sessionid) with #HttpOnly_
    const isHttpOnly = /^#HttpOnly_/i.test(trimmed);
    if (trimmed.startsWith('#') && !isHttpOnly) continue;

    const normalized = isHttpOnly ? trimmed.replace(/^#HttpOnly_/i, '') : line;
    const parts = normalized.split('\t');
    if (parts.length >= 7) {
      const domain = parts[0].trim().toLowerCase();
      if (domain !== 'instagram.com' && !domain.endsWith('.instagram.com')) continue;
      const name = parts[5].trim();
      const value = parts.slice(6).join('\t').trim();
      if (name) cookieMap.set(name, value);
    } else if (trimmed.includes('=')) {
      for (const pair of trimmed.split(';')) {
        const eq = pair.indexOf('=');
        if (eq > 0) {
          const name = pair.slice(0, eq).trim();
          const value = pair.slice(eq + 1).trim();
          if (name) cookieMap.set(name, value);
        }
      }
    }
  }
  return [...cookieMap.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function pickBestCandidateUrl(cands) {
  if (!Array.isArray(cands) || cands.length === 0) return null;
  let best = cands[0];
  for (const cand of cands) {
    if ((cand?.width || 0) * (cand?.height || 0) > (best?.width || 0) * (best?.height || 0)) {
      best = cand;
    }
  }
  return best?.url || null;
}

function extractFromMediaObject(obj) {
  if (!obj || typeof obj !== 'object') return null;

  if (Array.isArray(obj.carousel_media) && obj.carousel_media.length > 0) {
    const imageUrls = obj.carousel_media
      .map((cm) => pickBestCandidateUrl(cm?.image_versions2?.candidates))
      .filter(Boolean);
    if (imageUrls.length > 0) {
      return {
        imageUrls,
        author: obj.user?.username || null,
        title: obj.caption?.text || null,
      };
    }
  }

  const edges = obj.edge_sidecar_to_children?.edges;
  if (Array.isArray(edges) && edges.length > 0) {
    const imageUrls = edges.map((e) => e?.node?.display_url).filter(Boolean);
    if (imageUrls.length > 0) {
      return {
        imageUrls,
        author: obj.owner?.username || null,
        title: obj.edge_media_to_caption?.edges?.[0]?.node?.text || null,
      };
    }
  }

  const singleV1 = pickBestCandidateUrl(obj.image_versions2?.candidates);
  if (singleV1) {
    return {
      imageUrls: [singleV1],
      author: obj.user?.username || null,
      title: obj.caption?.text || null,
    };
  }

  if (typeof obj.display_url === 'string' && obj.display_url.startsWith('https://')) {
    return {
      imageUrls: [obj.display_url],
      author: obj.owner?.username || null,
      title: obj.edge_media_to_caption?.edges?.[0]?.node?.text || null,
    };
  }

  return null;
}

function extractFromApiJson(json) {
  const roots = [
    json?.items?.[0],
    json?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0],
    json?.data?.xdt_shortcode_media,
    json?.graphql?.shortcode_media,
    json?.data?.shortcode_media,
  ];
  for (const root of roots) {
    const found = extractFromMediaObject(root);
    if (found) return found;
  }
  return null;
}

export function extractMediaFromPageHtml(html, shortcode, mediaId) {
  const scriptRegex = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let bestMatch = null;
  let match;

  while ((match = scriptRegex.exec(html)) !== null) {
    const raw = match[1];
    if (
      !raw.includes(shortcode) &&
      !raw.includes('xdt_api__v1__media__shortcode__web_info') &&
      !raw.includes('xdt_shortcode_media')
    ) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    const stack = [parsed];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) stack.push(node[i]);
        continue;
      }

      const directTarget =
        node.xdt_api__v1__media__shortcode__web_info?.items?.[0] ||
        node.xdt_shortcode_media ||
        node.shortcode_media;
      if (directTarget) {
        const res = extractFromMediaObject(directTarget);
        if (res) {
          if (res.imageUrls.length > 1) return res;
          if (!bestMatch) bestMatch = res;
        }
      }

      const matchesPost =
        node.code === shortcode ||
        node.shortcode === shortcode ||
        (mediaId && (String(node.pk) === String(mediaId) || String(node.id).split('_')[0] === String(mediaId)));
      if (matchesPost) {
        const res = extractFromMediaObject(node);
        if (res) {
          if (res.imageUrls.length > 1) return res;
          if (!bestMatch) bestMatch = res;
        }
      }

      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') stack.push(val);
      }
    }
  }

  return bestMatch;
}

/**
 * Resolve Instagram carousel / media using cookies via web API, authenticated page SSR, mobile API, and GraphQL
 */
async function resolveWithCookies(shortcode, mediaId, cookieStr) {
  if (!/(?:^|;\s*)sessionid=[^;]+/.test(cookieStr)) {
    throw new Error('cookies are missing sessionid (re-export cookies while logged in)');
  }

  const csrfMatch = cookieStr.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  const csrfToken = csrfMatch ? csrfMatch[1].trim() : null;
  const referer = `https://www.instagram.com/p/${shortcode}/`;
  const errors = [];

  const webApiHeaders = {
    'User-Agent': UA,
    Cookie: cookieStr,
    'x-ig-app-id': '936619743392459',
    'x-asbd-id': '129477',
    'x-ig-www-claim': '0',
    'x-requested-with': 'XMLHttpRequest',
    Referer: referer,
    Origin: 'https://www.instagram.com',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    Accept: '*/*',
    ...(csrfToken ? { 'x-csrftoken': csrfToken } : {}),
  };

  const jsonEndpoints = [
    {
      label: 'web-api',
      url: `https://www.instagram.com/api/v1/media/${mediaId}/info/`,
      headers: webApiHeaders,
    },
    {
      label: 'mobile-api',
      url: `https://i.instagram.com/api/v1/media/${mediaId}/info/`,
      headers: {
        'User-Agent': MOBILE_UA,
        Cookie: cookieStr,
        'x-ig-app-id': '124024574287414',
        Accept: '*/*',
        ...(csrfToken ? { 'x-csrftoken': csrfToken } : {}),
      },
    },
  ];

  for (const ep of jsonEndpoints) {
    try {
      const res = await fetch(ep.url, { headers: ep.headers });
      if (res.url?.includes('/accounts/login')) {
        errors.push(`${ep.label}: redirected to login`);
        continue;
      }
      if (!res.ok) {
        errors.push(`${ep.label}: HTTP ${res.status}`);
        continue;
      }
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('json')) {
        errors.push(`${ep.label}: non-JSON response`);
        continue;
      }
      const json = await res.json();
      if (json.require_login) {
        errors.push(`${ep.label}: login required`);
        continue;
      }
      const found = extractFromApiJson(json);
      if (found) return found;
      errors.push(`${ep.label}: ${json.message || 'no media items'}`);
    } catch (err) {
      errors.push(`${ep.label}: ${err.message}`);
    }
  }

  // Authenticated post page SSR HTML (<script type="application/json"> with Relay media payload)
  let lsdToken = 'AVqbxe3J_YA';
  try {
    const pageRes = await fetch(referer, {
      headers: {
        'User-Agent': UA,
        Cookie: cookieStr,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      },
    });
    if (pageRes.url?.includes('/accounts/login')) {
      errors.push('page-ssr: redirected to login');
    } else if (!pageRes.ok) {
      errors.push(`page-ssr: HTTP ${pageRes.status}`);
    } else {
      const html = await pageRes.text();
      const lsdMatch = html.match(/"LSD",\[\],\{"token":"([^"]+)"\}/) || html.match(/name="lsd"\s+value="([^"]+)"/i);
      if (lsdMatch) lsdToken = lsdMatch[1];

      const found = extractMediaFromPageHtml(html, shortcode, mediaId);
      if (found) return found;
      errors.push('page-ssr: no media JSON found in page HTML');
    }
  } catch (err) {
    errors.push(`page-ssr: ${err.message}`);
  }

  // shortcut: GraphQL doc_id values rotate periodically; update if Instagram retires them
  const gqlQueries = [
    { name: 'PolarisPostActionLoadPostQueryQuery', docId: '8845758582119845' },
    { name: 'PolarisPostRootQuery', docId: '26130443479876713' },
  ];

  for (const query of gqlQueries) {
    try {
      const body = new URLSearchParams({
        lsd: lsdToken,
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: query.name,
        variables: JSON.stringify({ shortcode }),
        doc_id: query.docId,
      });
      const res = await fetch('https://www.instagram.com/graphql/query', {
        method: 'POST',
        headers: {
          ...webApiHeaders,
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-fb-lsd': lsdToken,
          'x-fb-friendly-name': query.name,
        },
        body: body.toString(),
      });
      if (!res.ok) {
        errors.push(`graphql(${query.name}): HTTP ${res.status}`);
        continue;
      }
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('json')) {
        errors.push(`graphql(${query.name}): non-JSON response`);
        continue;
      }
      const json = await res.json();
      const found = extractFromApiJson(json);
      if (found) return found;
      errors.push(`graphql(${query.name}): ${json.message || 'no media data'}`);
    } catch (err) {
      errors.push(`graphql(${query.name}): ${err.message}`);
    }
  }

  throw new Error(errors.join('; ') || 'Failed to resolve Instagram post via cookies');
}

export function extractEmbedImageUrls(html) {
  const cleanUrls = [];

  // Match both plain JSON and JS-escaped JSON (\"display_url\":\"...\") in embed scripts
  const displayUrlRegex = /\\?"display_url\\?"\s*:\s*\\?"(https?:[^"]+?)\\?"/g;
  let match;
  while ((match = displayUrlRegex.exec(html)) !== null) {
    const rawUrl = match[1].replace(/\\+u0026/g, '&').replace(/\\/g, '');
    if (rawUrl.startsWith('https://') && !cleanUrls.includes(rawUrl)) {
      cleanUrls.push(rawUrl);
    }
  }

  if (cleanUrls.length === 0) {
    const imgMatch =
      html.match(/class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]*src=["']([^"']+)["']/i) ||
      html.match(/src=["']([^"']+)["'][^>]*class=["'][^"']*EmbeddedMediaImage[^"']*["']/i) ||
      html.match(/<img[^>]+src=["'](https:\/\/[^"']*(?:cdninstagram|fbcdn)[^"']*)["']/i);
    if (imgMatch) {
      cleanUrls.push(imgMatch[1].replace(/&amp;/g, '&'));
    }
  }

  return cleanUrls;
}

// ponytail: embed HTML regex scraping; upgrade to official Graph API if user has Meta App token.
async function resolveWithEmbedHtml(shortcode) {
  const embedUrl = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
  const res = await fetch(embedUrl, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (!res.ok) {
    throw new Error(`Instagram embed page returned HTTP ${res.status}`);
  }

  const html = await res.text();
  const cleanUrls = extractEmbedImageUrls(html);

  if (cleanUrls.length === 0) {
    throw new Error('No images found in Instagram embed page.');
  }

  let author = null;
  const authorMatch =
    html.match(/class=["'][^"']*UsernameText[^"']*["'][^>]*>([^<]+)<\/span>/i) ||
    html.match(/"username"\s*:\s*"([^"]+)"/i) ||
    html.match(/href=["']\/([^"'\/?#]+)\/["'][^>]*class=["'][^"']*Avatar/i);
  if (authorMatch) {
    author = authorMatch[1].trim();
  }

  let title = null;
  const captionMatch = html.match(/class=["'][^"']*Caption[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  if (captionMatch) {
    title = captionMatch[1].replace(/<[^>]+>/g, '').trim();
  }

  return {
    imageUrls: cleanUrls,
    author,
    title,
  };
}

/**
 * Resolve Instagram post via public oEmbed.
 */
async function resolveWithOembed(shortcode) {
  const canonical = `https://www.instagram.com/p/${shortcode}/`;
  const urls = [
    `https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(canonical)}`,
    `https://api.instagram.com/oembed/?url=${encodeURIComponent(canonical)}`,
  ];

  for (const apiUrl of urls) {
    try {
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (!data.thumbnail_url) continue;

      const mediaId = (data.media_id || '').split('_')[0];
      return {
        mediaId: mediaId || shortcodeToMediaId(shortcode),
        thumbnailUrl: data.thumbnail_url,
        author: data.author_name || null,
        title: data.title || null,
      };
    } catch {
      // try next URL
    }
  }
  return null;
}

/**
 * Main resolve function for Instagram.
 * opts: { allImages?: boolean, cookies?: string }
 */
export async function resolveInstagramImage(postUrl, opts = {}) {
  const sc = extractShortcode(postUrl);
  if (!sc) {
    throw new Error('Could not extract shortcode from Instagram URL.');
  }

  const mediaId = shortcodeToMediaId(sc);
  const cookieStr = opts.cookies ? parseNetscapeCookies(opts.cookies) : '';
  let cookieError = null;

  // 1. If cookies are provided, resolve directly via authenticated endpoints
  if (cookieStr) {
    try {
      const cookieResult = await resolveWithCookies(sc, mediaId, cookieStr);
      const urls = opts.allImages ? cookieResult.imageUrls : [cookieResult.imageUrls[0]];
      return {
        imageUrls: urls,
        author: cookieResult.author,
        title: cookieResult.title,
        isCarousel: cookieResult.imageUrls.length > 1,
      };
    } catch (err) {
      cookieError = err.message;
      // Fall through to public resolvers if cookie endpoint fails
    }
  } else if (opts.cookies) {
    cookieError = 'no valid Instagram cookies found';
  }

  // 2. Public resolvers (no cookies or cookie fallback)
  // 2a. Embed HTML page (works reliably for public posts without 400 error)
  try {
    const embedResult = await resolveWithEmbedHtml(sc);
    const urls = opts.allImages ? embedResult.imageUrls : [embedResult.imageUrls[0]];
    let warning = null;
    if (opts.allImages && embedResult.imageUrls.length === 1) {
      warning = cookieError
        ? `Cookie auth failed (${cookieError}). Fell back to public embed and downloaded 1 image.`
        : !cookieStr
          ? 'Carousel post may require Instagram cookies to download all slides. Downloaded visible image(s).'
          : null;
    }
    return {
      imageUrls: urls,
      author: embedResult.author,
      title: embedResult.title,
      warning,
      isCarousel: urls.length > 1,
    };
  } catch {}

  // 2b. oEmbed fallback
  try {
    const oembed = await resolveWithOembed(sc);
    if (oembed?.thumbnailUrl) {
      let warning = null;
      if (opts.allImages) {
        warning = cookieError
          ? `Cookie auth failed (${cookieError}). Fell back to oEmbed cover image.`
          : 'Carousel post requires Instagram cookies to download all slides. Downloading cover image.';
      }
      return {
        imageUrls: [oembed.thumbnailUrl],
        author: oembed.author,
        title: oembed.title,
        warning,
        isCarousel: false,
      };
    }
  } catch {}

  const detail = cookieError ? ` (${cookieError})` : '';
  throw new Error(
    `Failed to resolve Instagram post (${sc})${detail}. If the post is private or login-walled, provide valid cookies via -c <cookies.txt>.`
  );
}
