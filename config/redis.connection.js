const { Redis } = require('@upstash/redis');

const hasUpstashConfig = Boolean(
  process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
);

const redis = hasUpstashConfig
  ? new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    })
  : null;

// L1 in-memory cache + in-flight stampede guard
const localCache = new Map(); // key -> { value, expiresAt }
const inflight = new Map(); // key -> Promise

function getLocal(key) {
  const entry = localCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    localCache.delete(key);
    return null;
  }
  return entry.value;
}

function setLocal(key, value, ttlSeconds = 60) {
  if (localCache.size > 2000) {
    const firstKey = localCache.keys().next().value;
    if (firstKey) localCache.delete(firstKey);
  }
  localCache.set(key, {
    value,
    expiresAt: Date.now() + Math.max(1, ttlSeconds) * 1000,
  });
}

async function redisSet(key, value, ttlSeconds = 0) {
  if (ttlSeconds > 0) {
    setLocal(key, value, ttlSeconds);
  }
  if (!redis) return false;
  try {
    if (ttlSeconds > 0) {
      await redis.set(key, value, { ex: ttlSeconds });
    } else {
      await redis.set(key, value);
    }
    return true;
  } catch (err) {
    console.warn('[Redis] set error:', err.message);
    return false;
  }
}

async function redisGet(key) {
  const mem = getLocal(key);
  if (mem !== null && mem !== undefined) return mem;
  if (!redis) return null;
  try {
    const val = await redis.get(key);
    if (val !== null && val !== undefined) {
      setLocal(key, val, 60);
    }
    return val;
  } catch (err) {
    console.warn('[Redis] get error:', err.message);
    return null;
  }
}

async function redisDel(key) {
  localCache.delete(key);
  if (!redis) return false;
  try {
    await redis.del(key);
    return true;
  } catch (err) {
    console.warn('[Redis] del error:', err.message);
    return false;
  }
}

async function redisSadd(setKey, ...members) {
  if (!redis || !members.length) return 0;
  try {
    return await redis.sadd(setKey, ...members);
  } catch (err) {
    console.warn('[Redis] sadd error:', err.message);
    return 0;
  }
}

async function redisSrem(setKey, ...members) {
  if (!redis || !members.length) return 0;
  try {
    return await redis.srem(setKey, ...members);
  } catch (err) {
    console.warn('[Redis] srem error:', err.message);
    return 0;
  }
}

async function redisSismember(setKey, member) {
  if (!redis) return 0;
  try {
    return await redis.sismember(setKey, member);
  } catch (err) {
    return 0;
  }
}

async function redisSmembers(setKey) {
  if (!redis) return [];
  try {
    return await redis.smembers(setKey);
  } catch (err) {
    return [];
  }
}

/**
 * Two-tier L1 (Memory) + L2 (Upstash Redis) read-through cache with stampede protection
 */
async function cacheWrap(key, ttlSeconds, fetcher) {
  const mem = getLocal(key);
  if (mem !== null && mem !== undefined) {
    return mem;
  }

  if (inflight.has(key)) {
    return inflight.get(key);
  }

  const work = (async () => {
    try {
      if (redis) {
        try {
          const remote = await redis.get(key);
          if (remote !== null && remote !== undefined) {
            setLocal(key, remote, ttlSeconds);
            return remote;
          }
        } catch (err) {
          console.warn('[Redis] cacheWrap get error:', err.message);
        }
      }

      const fresh = await fetcher();
      if (fresh !== null && fresh !== undefined) {
        setLocal(key, fresh, ttlSeconds);
        if (redis) {
          redis.set(key, fresh, { ex: ttlSeconds }).catch((err) => {
            console.warn('[Redis] cacheWrap set error:', err.message);
          });
        }
      }
      return fresh;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, work);
  return work;
}

module.exports = {
  redis,
  hasUpstashConfig,
  redisSet,
  redisGet,
  redisDel,
  redisSadd,
  redisSrem,
  redisSismember,
  redisSmembers,
  cacheWrap,
};
