-- Takes the monitors that are due and sets their next run, in one step.
-- Redis runs nothing else during a script, so two schedulers can't take the
-- same run. Every run taken is also written to the pending set, so a
-- scheduler that crashes before it queues the job doesn't lose the run.
--
-- KEYS: due set, intervals, pending set, version
-- ARGV: time now, most monitors to take, seconds a run may be late,
--       longest wait for a new run after a missed one
-- All times are whole seconds. Returns {taken, skipped},
-- or nil if there is no version, because Redis has lost its data.

if redis.call('EXISTS', KEYS[4]) == 0 then return nil end

local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local grace = tonumber(ARGV[3])
local catch_up = tonumber(ARGV[4])

-- The first time after now where time mod every = id mod every.
-- due-set.ts has the same rule for new monitors.
local function next_run(id, every)
  return now + 1 + (id - now - 1) % every
end

local due = redis.call('ZRANGE', KEYS[1], '-inf', now, 'BYSCORE',
  'LIMIT', 0, limit, 'WITHSCORES')
local taken, skipped = 0, 0

for i = 1, #due, 2 do
  local id, run_at = due[i], tonumber(due[i + 1])
  local interval = tonumber(redis.call('HGET', KEYS[2], id))
  if now - run_at > grace then
    -- Missed, for example while no scheduler ran. Don't queue the old run.
    -- Give the monitor one new run soon, even if its interval is a day.
    redis.call('ZADD', KEYS[1], next_run(id, math.min(interval, catch_up)), id)
    skipped = skipped + 1
  else
    local run = string.format('%s-%.0f', id, run_at * 1000)
    redis.call('ZADD', KEYS[3], run_at, run)
    redis.call('ZADD', KEYS[1], next_run(id, interval), id)
    taken = taken + 1
  end
end

return { taken, skipped }
