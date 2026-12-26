-- Takes one of a host's check slots, if one is free. Redis runs nothing else
-- during a script, so workers can't both take the last one.
--
-- KEYS: the host's slots, a sorted set of tokens scored by when they run out
-- ARGV: new token, most slots, how long a slot lasts in ms
-- Returns 1 if the slot was taken, or 0 if the host is full.

-- The clock of Redis, so workers don't need to agree on the time.
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local lasts = tonumber(ARGV[3])

-- Slots that were never given back, because their worker died.
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end

redis.call('ZADD', KEYS[1], now + lasts, ARGV[1])
-- The newest slot runs out last, so the whole key can go with it.
redis.call('PEXPIRE', KEYS[1], lasts)
return 1
