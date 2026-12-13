// AI & Wikipedia Artist Biography Service (OpenRouter edition)
// Wikipedia knowledge base + OpenRouter LLM for Apple Music-style editorial bios

const bioCache = new Map(); // artistName -> bio text

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

// Pick a model. :free variants exist; paid variants are very cheap.
// For 120-180 words of editorial prose, a 70B-class model is plenty.
const BIO_MODEL = process.env.OPENROUTER_BIO_MODEL || 'meta-llama/llama-3.3-70b-instruct:free';

// If your app has a public URL/name, set these for OpenRouter rankings.
// They are optional but recommended; missing X-Title has caused 404/403s for some clients.
const SITE_URL = process.env.SITE_URL || '';
const SITE_NAME = process.env.SITE_NAME || 'BitChord';

async function fetchWikipediaSummary(artistName) {
  try {
    const directUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(artistName)}`;
    const res = await fetch(directUrl, {
      headers: { 'User-Agent': 'BitChordMusicApp/1.0 (https://github.com/kushagrasinghx/BitChord)' },
      signal: AbortSignal.timeout(4000),
    });

    if (res.ok) {
      const data = await res.json();
      if (data.extract && data.extract.length > 50) return data.extract;
    }

    const searchUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(artistName + ' musician')}&limit=1&namespace=0&format=json`;
    const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(4000) });
    if (searchRes.ok) {
      const [, titles] = await searchRes.json();
      if (titles && titles.length > 0) {
        const altUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titles[0])}`;
        const altRes = await fetch(altUrl, { signal: AbortSignal.timeout(3000) });
        if (altRes.ok) {
          const altData = await altRes.json();
          if (altData.extract && altData.extract.length > 50) return altData.extract;
        }
      }
    }
  } catch (err) {
    console.warn(`[Wikipedia] Could not fetch summary for ${artistName}:`, err.message);
  }
  return null;
}

async function polishWithOpenRouter(artistName, sourceContext) {
  if (!OPENROUTER_API_KEY) {
    console.warn('[OpenRouter] OPENROUTER_API_KEY is not set — skipping bio generation.');
    return null;
  }

  const headers = {
    Authorization: `Bearer ${OPENROUTER_API_KEY}`,
    'Content-Type': 'application/json',
  };
  if (SITE_URL) headers['HTTP-Referer'] = SITE_URL;
  if (SITE_NAME) headers['X-Title'] = SITE_NAME;

  try {
    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: BIO_MODEL,
        messages: [
          {
            role: 'system',
            content:
              'You are a world-class music editorial writer. Write evocative, authoritative "About the Artist" biographies in the style of Apple Music. Never include preamble, greetings, or conversational headers. Write in a confident, celebratory, poetic tone. and add genrated via ai ',
          },
          {
            role: 'user',
            content: `Based on this factual background about ${artistName}: "${sourceContext}", write a concise 2-paragraph music editorial biography celebrating their sound, breakout hits, artistic identity, and cultural impact. Around 120-180 words. Do not write any preamble or heading — start directly with the biography.`,
          },
        ],
        temperature: 0.7,
        max_tokens: 250,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[OpenRouter] ${res.status} for ${artistName}: ${errText.slice(0, 200)}`);
      return null;
    }

    const json = await res.json();
    let text = (json.choices?.[0]?.message?.content || '').trim();
    // Clean up common conversational prefixes (same as before)
    text = text.replace(/^(here is|here's|certainly|sure)[^\n:]*[:\n]+/i, '').trim();
    if (text.length > 80) return text;
  } catch (err) {
    console.warn(`[OpenRouter] Generation skipped for ${artistName}:`, err.message);
  }
  return null;
}

async function getEnhancedArtistBio(artistName, ytBio = null) {
  if (!artistName) return ytBio || '';

  const cacheKey = artistName.trim().toLowerCase();
  if (bioCache.has(cacheKey)) return bioCache.get(cacheKey);

  const wikiExtract = await fetchWikipediaSummary(artistName);

  if (wikiExtract) {
    const aiBio = await polishWithOpenRouter(artistName, wikiExtract);
    if (aiBio) {
      bioCache.set(cacheKey, aiBio);
      return aiBio;
    }
    bioCache.set(cacheKey, wikiExtract);
    return wikiExtract;
  }

  if (ytBio && ytBio.trim().length > 40) {
    const aiBio = await polishWithOpenRouter(artistName, ytBio);
    if (aiBio) {
      bioCache.set(cacheKey, aiBio);
      return aiBio;
    }
    bioCache.set(cacheKey, ytBio);
    return ytBio;
  }

  const defaultBio = `${artistName} is an acclaimed musical artist celebrated for distinctive sound design, compelling songwriting, and dynamic global performances. Explore top releases and signature tracks above.`;
  bioCache.set(cacheKey, defaultBio);
  return defaultBio;
}

module.exports = {
  getEnhancedArtistBio,
  fetchWikipediaSummary,
};
