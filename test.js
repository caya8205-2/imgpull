import assert from 'node:assert';
import {
  isInstagramUrl,
  extractShortcode,
  isInstagramPostUrl,
  shortcodeToMediaId,
  parseNetscapeCookies,
  extractEmbedImageUrls,
  extractMediaFromPageHtml,
  resolveInstagramImage,
} from './src/instagram.js';
import { assertImageResponse } from './src/lib.js';

// Test 1: URL validation and shortcode extraction
assert.strictEqual(isInstagramUrl('https://www.instagram.com/p/DF7-mQ_y_tq/'), true);
assert.strictEqual(isInstagramUrl('https://example.com/p/123/'), false);
assert.strictEqual(extractShortcode('https://www.instagram.com/p/DF7-mQ_y_tq/'), 'DF7-mQ_y_tq');
assert.strictEqual(extractShortcode('https://www.instagram.com/reel/C1234567890/'), 'C1234567890');
assert.strictEqual(isInstagramPostUrl('https://www.instagram.com/p/DF7-mQ_y_tq/'), true);
assert.strictEqual(isInstagramPostUrl('https://www.instagram.com/explore/'), false);

// Test 2: Base64 shortcode to numeric mediaId conversion
// Single char 'B' (index 1) -> 1
assert.strictEqual(shortcodeToMediaId('B'), '1');
// 'BA' (1 * 64 + 0) -> 64
assert.strictEqual(shortcodeToMediaId('BA'), '64');
// 'BBA' (1 * 4096 + 1 * 64 + 0) -> 4160
assert.strictEqual(shortcodeToMediaId('BBA'), '4160');
// Private/collab shortcodes append a 28-char access key after the encoded media ID
assert.strictEqual(
  shortcodeToMediaId('DF7-mQ_y_tq' + 'A'.repeat(28)),
  shortcodeToMediaId('DF7-mQ_y_tq'),
);

// Test 3: Cookie parsing (including #HttpOnly_, domain filtering, and re-parsing raw cookie strings)
const netscapeMock = `# Netscape HTTP Cookie File
#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t1790000000\tsessionid\t123456%3Aabcd
.instagram.com\tTRUE\t/\tTRUE\t1790000000\tcsrftoken\ttoken_xyz
.google.com\tTRUE\t/\tTRUE\t1790000000\tNID\tshould_be_ignored
evilinstagram.com\tTRUE\t/\tTRUE\t1790000000\tsessionid\tfake_session
`;
const parsed = parseNetscapeCookies(netscapeMock);
assert(parsed.includes('sessionid=123456%3Aabcd'), 'Must parse #HttpOnly_ sessionid');
assert(parsed.includes('csrftoken=token_xyz'), 'Must contain csrftoken');
assert(!parsed.includes('NID='), 'Must ignore non-Instagram domains');
assert(!parsed.includes('fake_session'), 'Must reject suffix-spoofed domains');
assert.strictEqual(parseNetscapeCookies(parsed), parsed, 'Re-parsing cookie string must be idempotent');

// Test 4: Embed HTML image extraction (escaped JSON + deduplication)
const escapedEmbedHtml = `<script>window.__data = "{\\"display_url\\":\\"https:\\\\/\\\\/scontent.cdninstagram.com\\\\/1.jpg?a=1\\\\u0026b=2\\",\\"children\\":[{\\"display_url\\":\\"https:\\\\/\\\\/scontent.cdninstagram.com\\\\/1.jpg?a=1\\\\u0026b=2\\"},{\\"display_url\\":\\"https:\\\\/\\\\/scontent.cdninstagram.com\\\\/2.jpg?c=3\\\\u0026d=4\\"}]}";</script>`;
assert.deepStrictEqual(extractEmbedImageUrls(escapedEmbedHtml), [
  'https://scontent.cdninstagram.com/1.jpg?a=1&b=2',
  'https://scontent.cdninstagram.com/2.jpg?c=3&d=4',
]);

// Test 4b: Page SSR HTML JSON extraction prefers full carousel over single-image stub and ignores other posts
const ssrHtml = `
<script type="application/json">{"other":{"code":"OTHER123456","carousel_media":[{"image_versions2":{"candidates":[{"url":"https://scontent.cdninstagram.com/wrong.jpg","width":1080,"height":1080}]}}]}}</script>
<script type="application/json">{"stub":{"code":"DF7-mQ_y_tq","image_versions2":{"candidates":[{"url":"https://scontent.cdninstagram.com/cover-only.jpg","width":640,"height":640}]}}}</script>
<script type="application/json">{"require":[["ScheduledServerJS","handle",null,[{"__bbox":{"result":{"data":{"xdt_api__v1__media__shortcode__web_info":{"items":[{"code":"DF7-mQ_y_tq","user":{"username":"tester"},"carousel_media":[{"image_versions2":{"candidates":[{"url":"https://scontent.cdninstagram.com/s1-small.jpg","width":320,"height":320},{"url":"https://scontent.cdninstagram.com/s1-full.jpg","width":1080,"height":1350}]}},{"image_versions2":{"candidates":[{"url":"https://scontent.cdninstagram.com/s2-full.jpg","width":1080,"height":1350}]}}]}]}}}}}]]]}</script>
`;
const ssrExtracted = extractMediaFromPageHtml(ssrHtml, 'DF7-mQ_y_tq', shortcodeToMediaId('DF7-mQ_y_tq'));
assert.deepStrictEqual(ssrExtracted.imageUrls, [
  'https://scontent.cdninstagram.com/s1-full.jpg',
  'https://scontent.cdninstagram.com/s2-full.jpg',
]);
assert.strictEqual(ssrExtracted.author, 'tester');

// Test 5: cookie failure surfaces a warning when falling back to single-image embed
const origFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url) => {
    if (String(url).includes('/embed/captioned/')) {
      return new Response(
        '<img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/cover.jpg">',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    return new Response('<html>login</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };
  const res = await resolveInstagramImage('https://www.instagram.com/p/DF7-mQ_y_tq/', {
    allImages: true,
    cookies: 'csrftoken=abc',
  });
  assert.strictEqual(res.imageUrls.length, 1);
  assert.match(res.warning || '', /Cookie auth failed.*missing sessionid/);
} finally {
  globalThis.fetch = origFetch;
}

// Test 6: reject web pages before passing their HTML buffer to sharp
assert.throws(
  () => assertImageResponse('https://www.tiktok.com/@scout2015/video/6718335390845095173', 'text/html; charset=utf-8'),
  /TikTok post URLs are web pages, not direct image URLs/,
);
assert.throws(
  () => assertImageResponse('https://example.com/post', 'text/html'),
  /Expected an image response but example.com returned HTML/,
);
assert.doesNotThrow(() => assertImageResponse('https://example.com/image.png', 'image/png'));

console.log('All tests passed successfully.');
