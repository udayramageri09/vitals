-- Takes one token from a bucket, if it has one. A full bucket holds as many
-- tokens as it gets back in a minute, and they come back evenly. Redis runs
-- nothing else during a script, so two API processes can't take the same token.
--
-- KEYS: the bucket, a hash with its tokens and when they were counted
-- ARGV: tokens per minute
-- Returns 0 if a token was taken, or in how many ms there will be one.

-- The clock of Redis, so API processes don't need to agree on the time.
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local size = tonumber(ARGV[1])
local perMs = size / 60000

local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'at')
-- No key means a full bucket.
local tokens = tonumber(bucket[1]) or size
local at = tonumber(bucket[2]) or now
-- The clock can be set back, but that must not take tokens away.
tokens = math.min(size, tokens + math.max(0, now - at) * perMs)

-- Nothing is written, so asking again too early doesn't make the wait longer.
if tokens < 1 then return math.ceil((1 - tokens) / perMs) end

tokens = tokens - 1
redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
-- Redis never deletes a key by itself. By then the bucket is full again, which
-- is the same as no key.
redis.call('PEXPIRE', KEYS[1], math.ceil((size - tokens) / perMs))
return 0
