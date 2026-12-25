-- Applies the changes found by one sync, all or nothing.
--
-- KEYS: due set, intervals, pending set, version
-- ARGV: the version this sync started from ('' if there was none), the new
--       version, how many monitors to set, then an ID, an interval and a
--       first run for each, then the IDs to remove
-- Returns 1, or 0 if something else changed the monitors in the meantime.

if (redis.call('GET', KEYS[4]) or '') ~= ARGV[1] then return 0 end

local removed_from = 4 + 3 * tonumber(ARGV[3])
for i = 4, removed_from - 1, 3 do
  redis.call('HSET', KEYS[2], ARGV[i], ARGV[i + 1])
  redis.call('ZADD', KEYS[1], ARGV[i + 2], ARGV[i])
end

local removed = {}
for i = removed_from, #ARGV do
  redis.call('HDEL', KEYS[2], ARGV[i])
  redis.call('ZREM', KEYS[1], ARGV[i])
  removed[ARGV[i]] = true
end
if next(removed) then
  for _, run in ipairs(redis.call('ZRANGE', KEYS[3], 0, -1)) do
    if removed[string.match(run, '^%d+')] then
      redis.call('ZREM', KEYS[3], run)
    end
  end
end

redis.call('SET', KEYS[4], ARGV[2])
return 1
