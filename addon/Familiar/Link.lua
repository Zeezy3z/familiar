-- Runestrip uplink: encodes outgoing messages into a grid of solid-colour cells that the
-- Familiar companion reads from the screen. Byte protocol mirrors companion/src/link/codec.ts
-- (see docs/protocol.md). Nothing here reads input from outside the game; it only draws.
local _, ns = ...

local Link = {}
ns.Link = Link

local floor, min, max, random = math.floor, math.min, math.max, math.random
local byte, sub = string.byte, string.sub
local bxor = bit.bxor

Link.MAGIC = 0x46
Link.VERSION = 1
Link.HEADER = 13
Link.FINDER_CELLS = 8
Link.FLAG_IDLE = 1
Link.FLAG_REPEAT = 2
Link.FINDER = {
  { 255, 0, 255 }, { 0, 255, 0 }, { 0, 0, 0 }, { 28, 28, 28 },
  { 56, 56, 56 }, { 84, 84, 84 }, { 0, 255, 255 }, { 255, 255, 0 },
}
-- Channel levels of a 2-bit symbol component (must match companion/src/link/codec.ts LEVELS).
-- Kept low on purpose: some clients draw the strip brighter than asked, and a full-range ramp
-- (0/85/170/255) then clips its top steps so the companion can never read it. The decoder
-- calibrates from the ramp cells, which use these same levels.
Link.LEVELS = { [0] = 0, 28 / 255, 56 / 255, 84 / 255 }
local LEVEL = Link.LEVELS

local FINDER_R, FINDER_G, FINDER_B = {}, {}, {}
for i = 1, 8 do
  local f = Link.FINDER[i]
  FINDER_R[i], FINDER_G[i], FINDER_B[i] = f[1] / 255, f[2] / 255, f[3] / 255
end
local SYM_R, SYM_G, SYM_B = {}, {}, {}
for sym = 0, 63 do
  SYM_R[sym] = LEVEL[floor(sym / 16) % 4]
  SYM_G[sym] = LEVEL[floor(sym / 4) % 4]
  SYM_B[sym] = LEVEL[sym % 4]
end

-- RGB (0..1) of finder cell i (1..8): detection cells are full colour, ramp cells (3..6) are LEVELS.
function Link.FinderColor(i)
  return FINDER_R[i], FINDER_G[i], FINDER_B[i]
end

-- CRC-16/CCITT-FALSE ---------------------------------------------------------------------------
local CRC = {}
for i = 0, 255 do
  local c = i * 256
  for _ = 1, 8 do
    if c >= 32768 then c = bxor((c * 2) % 65536, 0x1021) else c = (c * 2) % 65536 end
  end
  CRC[i] = c
end

function Link.crc16(b, n)
  local crc = 0xFFFF
  for i = 1, n do
    crc = bxor((crc * 256) % 65536, CRC[bxor(floor(crc / 256), b[i]) % 256])
  end
  return crc
end

-- Capacity / packing ---------------------------------------------------------------------------
function Link.frameCapacity(cols, rows)
  return floor((cols * rows - Link.FINDER_CELLS) * 6 / 8)
end

function Link.payloadCapacity(cols, rows)
  return Link.frameCapacity(cols, rows) - Link.HEADER - 2
end

-- The largest message (encoded bytes) the strip can carry: 255 frames.
function Link.maxPayload()
  return Link.payloadCapacity(Link.cols, Link.rows) * 255
end

-- bytes (1-based array of 0..255) -> symbols (1-based array of 0..63), exactly `count` long
function Link.bytesToSymbols(b, count)
  local out, s, n = {}, 0, #b
  local i = 1
  while s < count do
    local v = (b[i] or 0) * 65536 + (b[i + 1] or 0) * 256 + (b[i + 2] or 0)
    if i > n then v = 0 end
    out[s + 1] = floor(v / 262144) % 64; s = s + 1
    if s < count then out[s + 1] = floor(v / 4096) % 64; s = s + 1 end
    if s < count then out[s + 1] = floor(v / 64) % 64; s = s + 1 end
    if s < count then out[s + 1] = v % 64; s = s + 1 end
    i = i + 3
  end
  return out
end

-- Build the full cell list (1-based, row-major) of symbols for one frame. Finder cells are
-- negative (-1..-8) so the renderer paints the fixed finder colours.
function Link.encodeFrame(cols, rows, seq, flags, msgId, chunkIdx, chunkCount, payload)
  local len = #payload
  local b = {
    Link.MAGIC, Link.VERSION, cols, rows,
    floor(seq / 256) % 256, seq % 256, flags % 256,
    floor(msgId / 256) % 256, msgId % 256,
    chunkIdx % 256, chunkCount % 256,
    floor(len / 256) % 256, len % 256,
  }
  for i = 1, len do b[Link.HEADER + i] = byte(payload, i) end
  local crc = Link.crc16(b, Link.HEADER + len)
  b[#b + 1] = floor(crc / 256)
  b[#b + 1] = crc % 256
  local total = cols * rows
  local syms = Link.bytesToSymbols(b, total - Link.FINDER_CELLS)
  local cells = {}
  for i = 1, Link.FINDER_CELLS do cells[i] = -i end
  for i = 1, #syms do cells[Link.FINDER_CELLS + i] = syms[i] end
  return cells
end

function Link.symbolColor(sym)
  return SYM_R[sym], SYM_G[sym], SYM_B[sym]
end

-- Outbox / scheduler ---------------------------------------------------------------------------
-- A message is a string; it is split into frames that each stay on screen for at least
-- `hold` seconds and `minFrames` rendered frames so a 30 fps capture never misses one.
-- Protocol constants: never saved per player (an older version saved them in FamiliarDB; Core
-- drops those at load).

Link.cols = 64
Link.rows = 4
Link.cell = 4 -- physical pixels per cell
Link.hold = 0.07
Link.inset = 0 -- physical pixels between the strip and its screen corner
Link.minFrames = 2
Link.idleCols = 32 -- idle beacon is a single thin row

-- Two O(1) doubly-linked message-descriptor FIFOs (urgent ahead of background traffic) plus an
-- unstarted-only key index for coalescing. Payloads are sliced lazily on Step() with zero tombstones.
local function newQueue() return { head = nil, tail = nil, frames = 0 } end
local urgentQ = newQueue()
local bgQ = newQueue()
local unstartedByKey = {}
local msgId = random(0, 65535)
local seq = random(0, 65535)
local currentKind, shownAt, shownFrames = nil, 0, 0
local lastIdleBump = 0

local function qPush(q, desc)
  local tail = q.tail
  desc.prev = tail
  desc.next = nil
  if tail then
    tail.next = desc
  else
    q.head = desc
  end
  q.tail = desc
  q.frames = q.frames + desc.remaining
end

local function qUnlink(q, desc)
  local prev, nxt = desc.prev, desc.next
  if prev then prev.next = nxt else q.head = nxt end
  if nxt then nxt.prev = prev else q.tail = prev end
  desc.prev = nil
  desc.next = nil
  q.frames = q.frames - desc.remaining
end

local function qPopFrame(q)
  local desc = q.head
  if not desc then return nil end
  if not desc.started then
    desc.started = true
    if desc.key and unstartedByKey[desc.key] == desc then
      unstartedByKey[desc.key] = nil
    end
  end
  local idx = desc.nextIdx
  local flags = desc.pass == 0 and 0 or Link.FLAG_REPEAT
  local chunk = sub(desc.payload, idx * desc.cap + 1, (idx + 1) * desc.cap)
  local cols, rows, id, count = desc.cols, desc.rows, desc.msgId, desc.count
  desc.nextIdx = idx + 1
  desc.remaining = desc.remaining - 1
  q.frames = q.frames - 1
  if desc.nextIdx >= count then
    if desc.reliable and desc.pass == 0 then
      desc.pass = 1
      desc.nextIdx = 0
    else
      local nxt = desc.next
      q.head = nxt
      if nxt then nxt.prev = nil else q.tail = nil end
      desc.prev = nil
      desc.next = nil
    end
  end
  return cols, rows, flags, id, idx, count, chunk
end

function Link.Enqueue(payload, opts)
  opts = opts or {}
  local cols, rows = Link.cols, Link.rows
  local cap = Link.payloadCapacity(cols, rows)
  if #payload > Link.maxPayload() then return false end
  local count = max(1, floor((#payload + cap - 1) / cap))
  local key = opts.key
  -- Coalesce: a keyed message replaces only an unstarted queued descriptor with that key.
  -- Once a message's first chunk starts, it leaves unstartedByKey so urgent preemption can never
  -- cause a later same-key message to truncate its remaining chunks.
  if key then
    local old = unstartedByKey[key]
    if old then
      qUnlink(old.q, old)
      unstartedByKey[key] = nil
    end
  end
  msgId = (msgId + 1) % 65536
  -- Urgent messages (moves, clicks, wheel, keys, layout) go ahead of background traffic (the quest
  -- log, hello), keeping their own order. The companion reassembles chunks per message id, so a
  -- background message may be interleaved.
  local q = opts.urgent and urgentQ or bgQ
  local reliable = opts.reliable and true or false
  local desc = {
    q = q,
    cols = cols,
    rows = rows,
    cap = cap,
    msgId = msgId,
    count = count,
    payload = payload,
    key = key,
    reliable = reliable,
    pass = 0,
    nextIdx = 0,
    remaining = reliable and (count * 2) or count,
    started = false,
    prev = nil,
    next = nil,
  }
  qPush(q, desc)
  if key then unstartedByKey[key] = desc end
  return true
end

function Link.QueueDepth() return urgentQ.frames + bgQ.frames end

-- Returns the cells to show now, or nil if the current frame should stay.
function Link.Step(now)
  shownFrames = shownFrames + 1
  if currentKind and (now - shownAt < Link.hold or shownFrames < Link.minFrames) then return nil end
  local cols, rows, flags, id, idx, count, chunk = qPopFrame(urgentQ)
  if not cols then
    cols, rows, flags, id, idx, count, chunk = qPopFrame(bgQ)
  end
  if cols then
    seq = (seq + 1) % 65536
    currentKind = "frame"
    shownAt, shownFrames = now, 0
    return Link.encodeFrame(cols, rows, seq, flags, id, idx, count, chunk), cols, rows
  end
  -- Idle beacon: a thin row whose seq ticks once a second (heartbeat).
  if currentKind ~= "idle" or now - lastIdleBump >= 1 then
    lastIdleBump = now
    seq = (seq + 1) % 65536
    currentKind = "idle"
    shownAt, shownFrames = now, 0
    return Link.encodeFrame(Link.idleCols, 1, seq, Link.FLAG_IDLE, 0, 0, 1, ""), Link.idleCols, 1
  end
  return nil
end

-- Rendering ------------------------------------------------------------------------------------
local strip, cellTex, painted = nil, {}, {}
local lastPaintCols, lastPaintRows = 0, 0

local function paint(cells, cols, rows)
  local n = cols * rows
  local maxCols = Link.cols
  if cols == lastPaintCols and rows == lastPaintRows then
    for r = 0, rows - 1 do
      local srcBase = r * cols
      local dstBase = r * maxCols
      for c = 0, cols - 1 do
        local slot = dstBase + c + 1
        local sym = cells[srcBase + c + 1]
        if painted[slot] ~= sym then
          local tex = cellTex[slot]
          if not painted[slot] then tex:Show() end
          if sym < 0 then
            tex:SetColorTexture(FINDER_R[-sym], FINDER_G[-sym], FINDER_B[-sym], 1)
          else
            tex:SetColorTexture(SYM_R[sym], SYM_G[sym], SYM_B[sym])
          end
          painted[slot] = sym
        end
      end
    end
    return n
  end
  for r = 0, Link.rows - 1 do
    local srcBase = r * cols
    local dstBase = r * maxCols
    for c = 0, maxCols - 1 do
      local slot = dstBase + c + 1
      if c < cols and r < rows then
        local sym = cells[srcBase + c + 1]
        if painted[slot] ~= sym then
          local tex = cellTex[slot]
          if not painted[slot] then tex:Show() end
          if sym < 0 then
            tex:SetColorTexture(FINDER_R[-sym], FINDER_G[-sym], FINDER_B[-sym], 1)
          else
            tex:SetColorTexture(SYM_R[sym], SYM_G[sym], SYM_B[sym])
          end
          painted[slot] = sym
        end
      elseif painted[slot] ~= false then
        cellTex[slot]:Hide()
        painted[slot] = false
      end
    end
  end
  lastPaintCols, lastPaintRows = cols, rows
  return n
end

-- 1 strip unit == 1 physical pixel: ignore UIParent's scale and use 768/physicalHeight.
local function pixelScale()
  local _, physH = GetPhysicalScreenSize()
  return 768 / physH
end

function Link.ApplyGeometry()
  if not strip then return end
  strip:SetIgnoreParentScale(true)
  strip:SetScale(pixelScale())
  strip:ClearAllPoints()
  local pos = ns.db and ns.db.stripPos or "TOPLEFT"
  local ox = (pos == "TOPLEFT" or pos == "BOTTOMLEFT") and 1 or -1
  local oy = (pos == "TOPLEFT" or pos == "TOPRIGHT") and -1 or 1
  strip:SetPoint(pos, UIParent, pos, ox * Link.inset, oy * Link.inset)
  strip:SetSize(Link.cols * Link.cell, Link.rows * Link.cell)
  for i, tex in ipairs(cellTex) do
    local c = (i - 1) % Link.cols
    local r = floor((i - 1) / Link.cols)
    tex:ClearAllPoints()
    tex:SetSize(Link.cell, Link.cell)
    tex:SetPoint("TOPLEFT", strip, "TOPLEFT", c * Link.cell, -r * Link.cell)
  end
end

function Link.Init()
  -- Parented to WorldFrame (anchored to UIParent's corner) so it keeps running when the UI is
  -- hidden with Alt+Z; the addon then reports ui=false and the companion hides the Glass at once.
  strip = CreateFrame("Frame", "FamiliarRunestrip", WorldFrame)
  strip:SetFrameStrata("TOOLTIP")
  strip:SetFrameLevel(9000)
  strip:SetClampedToScreen(true)
  strip:EnableMouse(false)
  painted = {}
  lastPaintCols, lastPaintRows = 0, 0
  for i = 1, Link.cols * Link.rows do
    local tex = strip:CreateTexture(nil, "OVERLAY", nil, 7)
    if tex.SetSnapToPixelGrid then
      tex:SetSnapToPixelGrid(true)
      tex:SetTexelSnappingBias(0)
    end
    cellTex[i] = tex
    painted[i] = nil
  end
  Link.ApplyGeometry()
  strip:RegisterEvent("DISPLAY_SIZE_CHANGED")
  strip:RegisterEvent("UI_SCALE_CHANGED")
  strip:SetScript("OnEvent", ns.Guard("strip geometry", function() Link.ApplyGeometry() end, true))
  strip:SetScript("OnUpdate", ns.Guard("strip", function()
    local cells, cols, rows = Link.Step(GetTime())
    if cells then paint(cells, cols, rows) end
  end))
  Link.frame = strip
end
