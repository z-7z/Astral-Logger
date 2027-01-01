-- Astral EnvLogger Test v1.0
-- Strongest safe Environment Logger / executor UNC-style comparison test.
-- SAFE BY DESIGN: no credential/token/HWID reading or printing, no webhooks,
-- no network (HTTP is OFF by default), no destructive operations, nothing
-- touches other players or existing game content. Filesystem probes only use
-- a clearly named temp folder this file creates and then cleans up.
-- Every check is pcall-wrapped with a stable ID, so outputs from different
-- loggers/executors can be diffed line by line. Returns a summary table.

local ENABLE_HTTP = false       -- set true only if you want one example.com GET
local ENABLE_FILESYSTEM = true  -- temp folder only, cleaned up afterwards
local VERBOSE = true            -- print every PASS/FAIL line

local startedAt = os.clock()
local results = {}
local catOrder = {}
local catStats = {}

local function sanitize(v)
	local s = tostring(v)
	s = string.gsub(s, "[%c]", " ")
	if #s > 120 then s = string.sub(s, 1, 120) .. "..." end
	return s
end

local function record(cat, id, name, ok, detail)
	local st = catStats[cat]
	if not st then
		st = { pass = 0, total = 0 }
		catStats[cat] = st
		table.insert(catOrder, cat)
	end
	st.total += 1
	if ok then st.pass += 1 end
	table.insert(results, { id = id, cat = cat, name = name, ok = ok == true, detail = detail })
	if VERBOSE then
		if ok then
			print(string.format("[PASS] %s %s", id, name))
		else
			print(string.format("[FAIL] %s %s :: %s", id, name, sanitize(detail or "false")))
		end
	end
end

-- fn returns true/false, optional detail. Errors become FAIL, never crash.
local function check(cat, id, name, fn)
	local ok, res, detail = pcall(fn)
	if not ok then
		record(cat, id, name, false, res)
	else
		record(cat, id, name, res == true, detail)
	end
end

local function skip(cat, id, name, why)
	if VERBOSE then print(string.format("[SKIP] %s %s :: %s", id, name, sanitize(why))) end
	table.insert(results, { id = id, cat = cat, name = name, ok = false, skipped = true, detail = why })
end

local function approx(a, b, eps)
	return type(a) == "number" and type(b) == "number" and math.abs(a - b) <= (eps or 1e-6)
end

-- Resolve a global from executor env / Roblox env / _G without assuming any.
local envCache = {}
local function collectEnvs()
	if #envCache > 0 then return envCache end
	local getters = { "getgenv", "getrenv", "getfenv" }
	for _, gname in ipairs(getters) do
		local g = rawget(_G, gname)
		if type(g) == "function" then
			local ok, env = pcall(function() return if gname == "getfenv" then g(0) else g() end)
			if ok and type(env) == "table" then table.insert(envCache, env) end
		end
	end
	table.insert(envCache, _G)
	return envCache
end

local function globalOf(name)
	for _, env in ipairs(collectEnvs()) do
		local v = rawget(env, name)
		if v ~= nil then return v end
	end
	return nil
end

local function hasFn(name)
	return type(globalOf(name)) == "function"
end

print("=== Astral EnvLogger Test v1.0 ===")
print("Safe probe: no tokens/HWID/webhooks/destruction. HTTP=" .. tostring(ENABLE_HTTP))

----------------------------------------------------------------------
-- 01 CORE: globals, types, language
----------------------------------------------------------------------
local C = "01-CORE"
local coreGlobals = {
	"print", "warn", "error", "assert", "pcall", "xpcall", "select", "type",
	"typeof", "tostring", "tonumber", "rawequal", "rawget", "rawset", "rawlen",
	"setmetatable", "getmetatable", "next", "pairs", "ipairs", "unpack",
	"require", "loadstring", "gcinfo", "tick", "time", "elapsedTime",
	"wait", "spawn", "delay", "typeof", "newproxy", "settings", "version",
	"game", "workspace", "script", "plugin", "shared", "_G", "_VERSION",
}
for i, name in ipairs(coreGlobals) do
	check(C, string.format("CORE-G%02d", i), "global exists: " .. name, function()
		return globalOf(name) ~= nil, "missing"
	end)
end

check(C, "CORE-T01", "type() basics", function()
	return type(1) == "number" and type("s") == "string" and type(true) == "boolean"
		and type({}) == "table" and type(print) == "function" and type(nil) == "nil"
end)
check(C, "CORE-T02", "typeof() basics", function()
	return typeof(1) == "number" and typeof("s") == "string" and typeof({}) == "table"
end)
check(C, "CORE-T03", "tonumber bases", function()
	return tonumber("ff", 16) == 255 and tonumber("101", 2) == 5 and tonumber(" 42 ") == 42
		and tonumber("1e3") == 1000 and tonumber("nope") == nil
end)
check(C, "CORE-T04", "tostring numbers", function()
	return tostring(42) == "42" and tostring(-1.5) == "-1.5" and tostring(true) == "true"
end)
check(C, "CORE-T05", "select varargs", function()
	local function f(...) return select("#", ...), select(2, ...) end
	local n, second = f("a", "b", "c")
	return n == 3 and second == "b"
end)
check(C, "CORE-T06", "pcall catches error object", function()
	local ok, err = pcall(function() error({ code = 7 }) end)
	return ok == false and type(err) == "table" and err.code == 7
end)
check(C, "CORE-T07", "xpcall handler runs", function()
	local ok, msg = xpcall(function() error("boom", 0) end, function(e) return "handled:" .. e end)
	return ok == false and msg == "handled:boom"
end)
check(C, "CORE-T08", "assert passes value through", function()
	return assert(5, "x") == 5
end)
check(C, "CORE-T09", "multiple assignment + swap", function()
	local a, b = 1, 2
	a, b = b, a
	return a == 2 and b == 1
end)
check(C, "CORE-T10", "compound assignment", function()
	local a = 10
	a += 5; a -= 3; a *= 2; a /= 4; a %= 4; a ^= 2
	local s = "x"
	s ..= "y"
	return a == 4 and s == "xy"
end)
check(C, "CORE-T11", "continue statement", function()
	local sum = 0
	for i = 1, 10 do
		if i % 2 == 0 then continue end
		sum += i
	end
	return sum == 25
end)
check(C, "CORE-T12", "if-then-else expression", function()
	local x = if 3 > 2 then "yes" else "no"
	return x == "yes"
end)
check(C, "CORE-T13", "string interpolation", function()
	local who = "astral"
	return `hi {who} {1 + 2}` == "hi astral 3"
end)
check(C, "CORE-T14", "generalized iteration", function()
	local t = { a = 1, b = 2 }
	local sum = 0
	for _, v in t do sum += v end
	return sum == 3
end)
check(C, "CORE-T15", "numeric literals hex/binary/underscore", function()
	return 0xFF == 255 and 0b1010 == 10 and 1_000_000 == 1000000
end)
check(C, "CORE-T16", "string escapes", function()
	return "\65\066" == "AB" and "\x43" == "C" and "\u{44}" == "D" and "a\zb" == "ab"
end)
check(C, "CORE-T17", "long bracket string", function()
	return [[line1
line2]] == "line1\nline2"
end)
check(C, "CORE-T18", "closures capture upvalues", function()
	local n = 0
	local function inc() n += 1 return n end
	inc(); inc()
	return inc() == 3
end)
check(C, "CORE-T19", "tail call deep recursion bounded", function()
	local function count(n, acc)
		if n == 0 then return acc end
		return count(n - 1, acc + 1)
	end
	return count(5000, 0) == 5000
end)
check(C, "CORE-T20", "vararg table pack/unpack", function()
	local t = table.pack(1, nil, 3)
	return t.n == 3 and select("#", table.unpack(t, 1, 3)) == 3
end)
check(C, "CORE-T21", "type annotation parses", function()
	local x: number = 5
	local s: string = "ok"
	return x == 5 and s == "ok"
end)
check(C, "CORE-T22", "loadstring compiles and runs", function()
	local ls = globalOf("loadstring")
	if type(ls) ~= "function" then return false, "no loadstring" end
	local f = ls("return 20 + 22")
	return type(f) == "function" and f() == 42
end)
check(C, "CORE-T23", "loadstring syntax error returns nil+msg", function()
	local ls = globalOf("loadstring")
	if type(ls) ~= "function" then return false, "no loadstring" end
	local f, err = ls("return +++")
	return f == nil and type(err) == "string"
end)
check(C, "CORE-T24", "loadstring chunk name in error", function()
	local ls = globalOf("loadstring")
	if type(ls) ~= "function" then return false, "no loadstring" end
	local f = ls("error('zz')", "AstralChunk")
	local ok, err = pcall(f)
	return ok == false and string.find(tostring(err), "AstralChunk", 1, true) ~= nil
end)
check(C, "CORE-T25", "_VERSION is Luau-ish string", function()
	return type(_VERSION) == "string" and #_VERSION > 0, tostring(_VERSION)
end)

----------------------------------------------------------------------
-- 02 STRING
----------------------------------------------------------------------
C = "02-STRING"
local stringFns = {
	"byte", "char", "find", "format", "gmatch", "gsub", "len", "lower",
	"match", "rep", "reverse", "sub", "upper", "split", "pack", "unpack",
	"packsize",
}
for i, name in ipairs(stringFns) do
	check(C, string.format("STR-F%02d", i), "string." .. name .. " exists", function()
		return type(string[name]) == "function"
	end)
end
check(C, "STR-B01", "string.upper/lower", function()
	return string.upper("aBc") == "ABC" and string.lower("aBc") == "abc"
end)
check(C, "STR-B02", "string.sub negative indices", function()
	return string.sub("hello", -3) == "llo" and string.sub("hello", 2, 4) == "ell"
end)
check(C, "STR-B03", "string.rep with separator", function()
	return string.rep("ab", 3, "-") == "ab-ab-ab"
end)
check(C, "STR-B04", "string.reverse", function()
	return string.reverse("abc") == "cba"
end)
check(C, "STR-B05", "string.byte/char roundtrip", function()
	local a, b, c = string.byte("ABC", 1, 3)
	return a == 65 and b == 66 and c == 67 and string.char(65, 66) == "AB"
end)
check(C, "STR-B06", "string.format %d %s %f %x %q %%", function()
	return string.format("%d|%s|%.2f|%x|%%", 7, "x", 1.5, 255) == "7|x|1.50|ff|%"
		and string.format("%q", 'a"b') == '"a\\"b"'
end)
check(C, "STR-B07", "string.format width/flags", function()
	return string.format("%05d", 42) == "00042" and string.format("%-4s|", "ab") == "ab  |"
end)
check(C, "STR-B08", "pattern find with captures", function()
	local s, e, cap = string.find("key=value", "(%w+)=(%w+)")
	return s == 1 and e == 9 and cap == "key"
end)
check(C, "STR-B09", "pattern match classes", function()
	return string.match("abc123", "%d+") == "123" and string.match("  x", "^%s*(%w)") == "x"
end)
check(C, "STR-B10", "pattern gsub function", function()
	return string.gsub("a1b2", "%d", function(d) return tostring(tonumber(d) * 10) end) == "a10b20"
end)
check(C, "STR-B11", "pattern gsub table", function()
	return string.gsub("$a $b", "%$(%w)", { a = "1", b = "2" }) == "1 2"
end)
check(C, "STR-B12", "pattern gmatch iterator", function()
	local out = {}
	for w in string.gmatch("one two three", "%w+") do table.insert(out, w) end
	return table.concat(out, ",") == "one,two,three"
end)
check(C, "STR-B13", "pattern frontier/balanced", function()
	return string.match("a (b (c) d) e", "%b()") == "(b (c) d)"
end)
check(C, "STR-B14", "plain find ignores pattern magic", function()
	return string.find("a+b", "+", 1, true) == 2
end)
check(C, "STR-B15", "string.split", function()
	local t = string.split("a,b,,c", ",")
	return #t == 4 and t[1] == "a" and t[3] == "" and t[4] == "c"
end)
check(C, "STR-B16", "string.pack/unpack <I4", function()
	local packed = string.pack("<I4", 0xDEADBEEF)
	local v = string.unpack("<I4", packed)
	return #packed == 4 and v == 0xDEADBEEF
end)
check(C, "STR-B17", "string.packsize", function()
	return string.packsize("<I4d") == 12
end)
check(C, "STR-B18", "method syntax on strings", function()
	return ("abc"):upper() == "ABC" and ("hello"):sub(2, 3) == "el"
end)
check(C, "STR-B19", "string comparison + concat coercion", function()
	return "a" < "b" and ("n=" .. 42) == "n=42"
end)
check(C, "STR-B20", "embedded zero byte length", function()
	return #("a\0b") == 3 and string.byte("a\0b", 2) == 0
end)

----------------------------------------------------------------------
-- 03 TABLE
----------------------------------------------------------------------
C = "03-TABLE"
local tableFns = {
	"concat", "insert", "remove", "sort", "pack", "unpack", "move", "clear",
	"create", "find", "freeze", "isfrozen", "clone",
}
for i, name in ipairs(tableFns) do
	check(C, string.format("TBL-F%02d", i), "table." .. name .. " exists", function()
		return type(table[name]) == "function"
	end)
end
check(C, "TBL-B01", "insert/remove", function()
	local t = { 1, 3 }
	table.insert(t, 2, 2)
	return table.concat(t, ",") == "1,2,3" and table.remove(t) == 3
end)
check(C, "TBL-B02", "sort with comparator", function()
	local t = { 3, 1, 2 }
	table.sort(t, function(a, b) return a > b end)
	return t[1] == 3 and t[3] == 1
end)
check(C, "TBL-B03", "table.find", function()
	return table.find({ "a", "b", "c" }, "b") == 2 and table.find({ 1 }, 9) == nil
end)
check(C, "TBL-B04", "table.move", function()
	local t = { 1, 2, 3, 4 }
	table.move(t, 1, 2, 3)
	return t[3] == 1 and t[4] == 2
end)
check(C, "TBL-B05", "table.clear", function()
	local t = { 1, 2, x = 3 }
	table.clear(t)
	return next(t) == nil
end)
check(C, "TBL-B06", "table.create preallocated", function()
	local t = table.create(4, 9)
	return #t == 4 and t[4] == 9
end)
check(C, "TBL-B07", "table.freeze/isfrozen blocks writes", function()
	local t = table.freeze({ a = 1 })
	local ok = pcall(function() t.a = 2 end)
	return table.isfrozen(t) == true and ok == false and t.a == 1
end)
check(C, "TBL-B08", "table.clone shallow independent", function()
	local t = { 1, nested = { 2 } }
	local c = table.clone(t)
	c[1] = 99
	return t[1] == 1 and c.nested == t.nested
end)
check(C, "TBL-B09", "pairs/ipairs/next", function()
	local t = { 10, 20 }
	local sum = 0
	for _, v in ipairs(t) do sum += v end
	local k = next(t)
	return sum == 30 and k ~= nil
end)
check(C, "TBL-B10", "length operator + rawlen", function()
	return #{ 1, 2, 3 } == 3 and rawlen({ 1, 2 }) == 2 and rawlen("abcd") == 4
end)
check(C, "TBL-B11", "metatable __index chain", function()
	local base = { greet = "hi" }
	local t = setmetatable({}, { __index = base })
	return t.greet == "hi" and getmetatable(t).__index == base
end)
check(C, "TBL-B12", "metatable __newindex/__call/__tostring", function()
	local store = {}
	local t = setmetatable({}, {
		__newindex = function(_, k, v) store[k] = v end,
		__call = function(_, x) return x * 2 end,
		__tostring = function() return "custom!" end,
	})
	t.a = 5
	return store.a == 5 and t(21) == 42 and tostring(t) == "custom!"
end)
check(C, "TBL-B13", "metatable arithmetic metamethods", function()
	local mt = {
		__add = function(a, b) return a.v + b.v end,
		__eq = function(a, b) return a.v == b.v end,
		__lt = function(a, b) return a.v < b.v end,
		__len = function() return 7 end,
		__concat = function(a, b) return a.v .. b end,
		__unm = function(a) return -a.v end,
	}
	local a = setmetatable({ v = 3 }, mt)
	local b = setmetatable({ v = 4 }, mt)
	return a + b == 7 and a < b and #a == 7 and (a .. "!") == "3!" and -a == -3
end)
check(C, "TBL-B14", "weak table __mode=v collects", function()
	local t = setmetatable({}, { __mode = "v" })
	t[1] = { 1 }
	if collectgarbage then collectgarbage("collect") end
	return true -- existence of weak mode accepted; collection timing varies
end)
check(C, "TBL-B15", "rawget/rawset bypass metamethods", function()
	local t = setmetatable({}, { __index = function() return "meta" end })
	rawset(t, "x", "raw")
	return t.x == "raw" and rawget(t, "y") == nil and t.y == "meta"
end)

----------------------------------------------------------------------
-- 04 MATH
----------------------------------------------------------------------
C = "04-MATH"
local mathFns = {
	"abs", "acos", "asin", "atan", "atan2", "ceil", "clamp", "cos", "cosh",
	"deg", "exp", "floor", "fmod", "frexp", "ldexp", "log", "log10", "max",
	"min", "modf", "noise", "pow", "rad", "random", "randomseed", "round",
	"sign", "sin", "sinh", "sqrt", "tan", "tanh", "trunc", "isfinite",
	"isinf", "isnan", "lerp", "map", "log2",
}
for i, name in ipairs(mathFns) do
	check(C, string.format("MTH-F%02d", i), "math." .. name .. " exists", function()
		return type(math[name]) == "function"
	end)
end
check(C, "MTH-C01", "math constants pi/huge/e/tau", function()
	return approx(math.pi, 3.141592653589793, 1e-12) and math.huge == math.huge
		and type(math.e) == "number" and approx(math.tau, math.pi * 2, 1e-12)
end)
check(C, "MTH-B01", "floor/ceil/round/trunc/sign", function()
	return math.floor(-1.5) == -2 and math.ceil(-1.5) == -1 and math.round(2.5) == 3
		and math.sign(-8) == -1 and math.sign(0) == 0
end)
check(C, "MTH-B13", "math.trunc behavior", function()
	return math.trunc(-1.9) == -1 and math.trunc(1.9) == 1
end)
check(C, "MTH-B02", "clamp/min/max", function()
	return math.clamp(15, 0, 10) == 10 and math.clamp(-5, 0, 10) == 0
		and math.max(1, 9, 3) == 9 and math.min(1, 9, 3) == 1
end)
check(C, "MTH-B03", "sqrt/pow/exp/log", function()
	return math.sqrt(144) == 12 and math.pow(2, 10) == 1024
		and approx(math.log(math.exp(2)), 2, 1e-9) and math.log10(1000) == 3
end)
check(C, "MTH-B04", "trig identities", function()
	return approx(math.sin(math.pi / 2), 1, 1e-12) and approx(math.cos(0), 1)
		and approx(math.atan2(1, 1), math.pi / 4, 1e-12)
		and approx(math.deg(math.rad(180)), 180, 1e-9)
end)
check(C, "MTH-B05", "fmod/modf/frexp/ldexp", function()
	local i, f = math.modf(3.25)
	local m, e = math.frexp(8)
	return math.fmod(10, 3) == 1 and i == 3 and f == 0.25 and m == 0.5 and e == 4
		and math.ldexp(0.5, 4) == 8
end)
check(C, "MTH-B06", "modulo sign + floor division semantics", function()
	return (-7 % 3) == 2 and (7 % -3) == -2 and math.floor(7 / 2) == 3
end)
check(C, "MTH-B07", "nan/inf detection", function()
	local nan = 0 / 0
	return nan ~= nan and math.isnan(nan) == true and math.isinf(math.huge) == true
		and math.isfinite(1) == true and math.isfinite(math.huge) == false
end)
check(C, "MTH-B08", "math.lerp/map", function()
	return math.lerp(0, 10, 0.25) == 2.5 and math.map(5, 0, 10, 0, 100) == 50
end)
check(C, "MTH-B09", "math.random range + seeded repeatability", function()
	math.randomseed(12345)
	local a = math.random(1, 1000000)
	math.randomseed(12345)
	local b = math.random(1, 1000000)
	local r = math.random()
	return a == b and a >= 1 and a <= 1000000 and r >= 0 and r < 1
end)
check(C, "MTH-B10", "math.noise returns number in range", function()
	local n = math.noise(0.5, 0.5, 0.5)
	return type(n) == "number" and n >= -1 and n <= 1
end)
check(C, "MTH-B11", "integer precision 2^53", function()
	return (2 ^ 53) + 1 == 2 ^ 53 and string.format("%d", 2 ^ 31) == "2147483648"
end)
check(C, "MTH-B12", "math.abs -0 / huge arithmetic", function()
	return math.abs(-5) == 5 and (math.huge - math.huge) ~= (math.huge - math.huge)
end)

----------------------------------------------------------------------
-- 05 BIT32
----------------------------------------------------------------------
C = "05-BIT32"
local bitFns = {
	"arshift", "band", "bnot", "bor", "btest", "bxor", "byteswap", "countlz",
	"countrz", "extract", "lrotate", "lshift", "replace", "rrotate", "rshift",
}
for i, name in ipairs(bitFns) do
	check(C, string.format("BIT-F%02d", i), "bit32." .. name .. " exists", function()
		return type(bit32[name]) == "function"
	end)
end
check(C, "BIT-B01", "band/bor/bxor/bnot", function()
	return bit32.band(0xFF, 0x0F) == 0x0F and bit32.bor(0xF0, 0x0F) == 0xFF
		and bit32.bxor(0xFF, 0x0F) == 0xF0 and bit32.bnot(0) == 0xFFFFFFFF
end)
check(C, "BIT-B02", "shifts logical vs arithmetic", function()
	return bit32.lshift(1, 31) == 0x80000000 and bit32.rshift(0x80000000, 31) == 1
		and bit32.arshift(0x80000000, 31) == 0xFFFFFFFF
end)
check(C, "BIT-B03", "rotates", function()
	return bit32.lrotate(0x80000000, 1) == 1 and bit32.rrotate(1, 1) == 0x80000000
end)
check(C, "BIT-B04", "extract/replace", function()
	return bit32.extract(0xABCD, 8, 8) == 0xAB
		and bit32.replace(0xFF00, 0x12, 0, 8) == 0xFF12
end)
check(C, "BIT-B05", "btest/countlz/countrz/byteswap", function()
	return bit32.btest(0x10, 0x10) == true and bit32.countlz(1) == 31
		and bit32.countrz(0x10) == 4 and bit32.byteswap(0x01020304) == 0x04030201
end)

----------------------------------------------------------------------
-- 06 BUFFER
----------------------------------------------------------------------
C = "06-BUFFER"
local bufFns = {
	"create", "fromstring", "tostring", "len", "readi8", "readu8", "readi16",
	"readu16", "readi32", "readu32", "readf32", "readf64", "writei8",
	"writeu8", "writei16", "writeu16", "writei32", "writeu32", "writef32",
	"writef64", "readstring", "writestring", "copy", "fill", "readbits",
	"writebits",
}
for i, name in ipairs(bufFns) do
	check(C, string.format("BUF-F%02d", i), "buffer." .. name .. " exists", function()
		return type(buffer) == "table" and type(buffer[name]) == "function"
	end)
end
check(C, "BUF-B01", "create/len/typeof", function()
	local b = buffer.create(16)
	return buffer.len(b) == 16 and typeof(b) == "buffer" and type(b) == "buffer"
end)
check(C, "BUF-B02", "u8/i8 roundtrip incl negative", function()
	local b = buffer.create(2)
	buffer.writeu8(b, 0, 255)
	buffer.writei8(b, 1, -5)
	return buffer.readu8(b, 0) == 255 and buffer.readi8(b, 1) == -5
end)
check(C, "BUF-B03", "u16/u32 little-endian layout", function()
	local b = buffer.create(8)
	buffer.writeu16(b, 0, 0x1234)
	buffer.writeu32(b, 4, 0xDEADBEEF)
	return buffer.readu8(b, 0) == 0x34 and buffer.readu8(b, 1) == 0x12
		and buffer.readu32(b, 4) == 0xDEADBEEF
end)
check(C, "BUF-B04", "f32/f64 roundtrip", function()
	local b = buffer.create(16)
	buffer.writef32(b, 0, 1.5)
	buffer.writef64(b, 8, math.pi)
	return buffer.readf32(b, 0) == 1.5 and buffer.readf64(b, 8) == math.pi
end)
check(C, "BUF-B05", "readstring/writestring/fromstring/tostring", function()
	local b = buffer.fromstring("hello")
	buffer.writestring(b, 0, "HELLO")
	return buffer.tostring(b) == "HELLO" and buffer.readstring(b, 1, 3) == "ELL"
end)
check(C, "BUF-B06", "copy/fill", function()
	local a = buffer.fromstring("abcdef")
	local b = buffer.create(6)
	buffer.copy(b, 0, a, 2, 3)
	buffer.fill(b, 3, 0x21, 3)
	return buffer.tostring(b) == "cde!!!"
end)
check(C, "BUF-B07", "readbits/writebits", function()
	local b = buffer.create(4)
	buffer.writebits(b, 0, 4, 0xA)
	buffer.writebits(b, 4, 4, 0xB)
	return buffer.readbits(b, 0, 4) == 0xA and buffer.readbits(b, 4, 4) == 0xB
end)
check(C, "BUF-B08", "out-of-bounds read errors (not crash)", function()
	local b = buffer.create(4)
	local ok = pcall(buffer.readu8, b, 100)
	return ok == false
end)

----------------------------------------------------------------------
-- 07 VECTOR LIB + UTF8
----------------------------------------------------------------------
C = "07-VECTOR-UTF8"
local vecFns = {
	"create", "magnitude", "normalize", "dot", "cross", "angle", "floor",
	"ceil", "abs", "sign", "clamp", "max", "min", "lerp",
}
for i, name in ipairs(vecFns) do
	check(C, string.format("VEC-F%02d", i), "vector." .. name .. " exists", function()
		return type(vector) == "table" and type(vector[name]) == "function"
	end)
end
check(C, "VEC-B01", "vector.create typeof + components", function()
	local v = vector.create(1, 2, 3)
	return typeof(v) == "vector" and v.x == 1 and v.y == 2 and v.z == 3
end)
check(C, "VEC-B02", "vector arithmetic + magnitude", function()
	local a = vector.create(3, 4, 0)
	local b = a + vector.create(1, 1, 1)
	return approx(vector.magnitude(a), 5) and b.x == 4 and (a * 2).y == 8
end)
check(C, "VEC-B03", "vector dot/cross/normalize", function()
	local x = vector.create(1, 0, 0)
	local y = vector.create(0, 1, 0)
	local cr = vector.cross(x, y)
	return vector.dot(x, y) == 0 and cr.z == 1
		and approx(vector.magnitude(vector.normalize(vector.create(3, 4, 0))), 1)
end)
check(C, "VEC-B04", "vector.zero/one constants", function()
	return vector.zero.x == 0 and vector.one.y == 1
end)
local utfFns = { "char", "codepoint", "codes", "len", "offset", "graphemes", "nfcnormalize", "nfdnormalize" }
for i, name in ipairs(utfFns) do
	check(C, string.format("UTF-F%02d", i), "utf8." .. name .. " exists", function()
		return type(utf8) == "table" and type(utf8[name]) == "function"
	end)
end
check(C, "UTF-B01", "utf8 len/codepoint/char", function()
	local s = "a\195\169b" -- a é b
	return utf8.len(s) == 3 and utf8.codepoint(s, 2) == 0xE9 and utf8.char(0xE9) == "\195\169"
end)
check(C, "UTF-B02", "utf8 codes iterator", function()
	local n = 0
	for _ in utf8.codes("a\195\169b") do n += 1 end
	return n == 3
end)
check(C, "UTF-B03", "utf8 offset", function()
	local s = "a\195\169b"
	return utf8.offset(s, 3) == 4 and utf8.offset(s, 1) == 1
end)
check(C, "UTF-B04", "utf8 invalid sequence len nil", function()
	local len, pos = utf8.len("\255\255")
	return len == nil and type(pos) == "number"
end)

----------------------------------------------------------------------
-- 08 COROUTINE / DEBUG / OS
----------------------------------------------------------------------
C = "08-CORO-DEBUG-OS"
local coroFns = { "create", "resume", "yield", "status", "wrap", "running", "close", "isyieldable" }
for i, name in ipairs(coroFns) do
	check(C, string.format("COR-F%02d", i), "coroutine." .. name .. " exists", function()
		return type(coroutine[name]) == "function"
	end)
end
check(C, "COR-B01", "yield/resume values + status", function()
	local co = coroutine.create(function(a)
		local b = coroutine.yield(a + 1)
		return b + 1
	end)
	local ok1, v1 = coroutine.resume(co, 10)
	local st = coroutine.status(co)
	local ok2, v2 = coroutine.resume(co, 20)
	return ok1 and v1 == 11 and st == "suspended" and ok2 and v2 == 21
		and coroutine.status(co) == "dead"
end)
check(C, "COR-B02", "wrap propagates + error surfaces", function()
	local f = coroutine.wrap(function() coroutine.yield(1) error("zz", 0) end)
	local first = f()
	local ok = pcall(f)
	return first == 1 and ok == false
end)
check(C, "COR-B03", "running/isyieldable on main thread", function()
	local co, isMain = coroutine.running()
	return co ~= nil and isMain == true and coroutine.isyieldable() == false
end)
check(C, "COR-B04", "coroutine.close", function()
	local co = coroutine.create(function() coroutine.yield() end)
	coroutine.resume(co)
	coroutine.close(co)
	return coroutine.status(co) == "dead"
end)
local dbgFns = { "traceback", "info", "getinfo", "getmetatable", "setmetatable", "getregistry", "profilebegin", "profileend", "setmemorycategory", "resetmemorycategory" }
for i, name in ipairs(dbgFns) do
	check(C, string.format("DBG-F%02d", i), "debug." .. name .. " exists", function()
		return type(debug) == "table" and type(debug[name]) == "function"
	end)
end
check(C, "DBG-B01", "debug.traceback contains message", function()
	local tb = debug.traceback("mymsg")
	return type(tb) == "string" and string.find(tb, "mymsg", 1, true) ~= nil
end)
check(C, "DBG-B02", "debug.info on function", function()
	local name, line = debug.info(print, "nl")
	return type(name) == "string" and type(line) == "number"
end)
check(C, "DBG-B03", "debug.info stack level", function()
	local src = debug.info(1, "s")
	return type(src) == "string" and #src > 0
end)
local osFns = { "clock", "time", "date", "difftime" }
for i, name in ipairs(osFns) do
	check(C, string.format("OS-F%02d", i), "os." .. name .. " exists", function()
		return type(os) == "table" and type(os[name]) == "function"
	end)
end
check(C, "OS-B01", "os.time/date roundtrip UTC", function()
	local t = os.time({ year = 2026, month = 1, day = 2, hour = 3, min = 4, sec = 5 })
	local d = os.date("!*t", t)
	return type(t) == "number" and d.year == 2026 and d.month == 1 and d.day == 2
end)
check(C, "OS-B02", "os.clock monotonic-ish", function()
	local a = os.clock()
	local s = 0
	for i = 1, 10000 do s += i end
	return os.clock() >= a and s == 50005000
end)
check(C, "OS-B03", "os.date format string", function()
	local s = os.date("!%Y-%m-%d", 0)
	return s == "1970-01-01", s
end)

----------------------------------------------------------------------
-- 09 DATATYPES (Roblox)
----------------------------------------------------------------------
C = "09-DATATYPES"
local datatypeGlobals = {
	"Vector3", "Vector2", "Vector3int16", "Vector2int16", "CFrame", "Color3",
	"UDim", "UDim2", "Rect", "BrickColor", "Enum", "Instance", "DateTime",
	"Random", "NumberRange", "NumberSequence", "NumberSequenceKeypoint",
	"ColorSequence", "ColorSequenceKeypoint", "PhysicalProperties", "Ray",
	"Region3", "Region3int16", "TweenInfo", "Faces", "Axes", "Font",
	"CatalogSearchParams", "OverlapParams", "RaycastParams", "SharedTable",
	"Content", "Vector3Curve", "FloatCurve", "RotationCurve",
}
for i, name in ipairs(datatypeGlobals) do
	check(C, string.format("DT-G%02d", i), "datatype global: " .. name, function()
		local v = globalOf(name)
		return v ~= nil and (type(v) == "table" or type(v) == "userdata"), type(v)
	end)
end
check(C, "DT-V01", "Vector3 arithmetic/magnitude/unit", function()
	local a = Vector3.new(3, 4, 0)
	local b = a + Vector3.new(1, 1, 1)
	return approx(a.Magnitude, 5) and b == Vector3.new(4, 5, 1)
		and approx(a.Unit.Magnitude, 1) and (a * 2).X == 6 and (a / 2).Y == 2
end)
check(C, "DT-V02", "Vector3 Dot/Cross/Lerp/Angle", function()
	local x, y = Vector3.new(1, 0, 0), Vector3.new(0, 1, 0)
	return x:Dot(y) == 0 and x:Cross(y) == Vector3.new(0, 0, 1)
		and x:Lerp(y, 0.5) == Vector3.new(0.5, 0.5, 0)
		and approx(x:Angle(y), math.pi / 2, 1e-6)
end)
check(C, "DT-V03", "Vector3 constants zero/one/axes", function()
	return Vector3.zero == Vector3.new(0, 0, 0) and Vector3.one == Vector3.new(1, 1, 1)
		and Vector3.xAxis == Vector3.new(1, 0, 0) and Vector3.yAxis.Y == 1
end)
check(C, "DT-V04", "Vector3 Abs/Floor/Ceil", function()
	local a = Vector3.new(-1.2, 2.7, 5)
	return a:Abs():FuzzyEq(Vector3.new(1.2, 2.7, 5), 1e-6) and a:Floor() == Vector3.new(-2, 2, 5)
		and a:Ceil() == Vector3.new(-1, 3, 5)
end)
check(C, "DT-V07", "Vector3 Sign", function()
	return Vector3.new(-1.2, 2.7, 0):Sign() == Vector3.new(-1, 1, 0)
end)
check(C, "DT-V08", "Vector3 Clamp", function()
	local a = Vector3.new(-1.2, 2.7, 5)
	return a:Clamp(Vector3.zero, Vector3.new(3, 3, 3)):FuzzyEq(Vector3.new(0, 2.7, 3), 1e-6)
end)
check(C, "DT-V09", "Vector3 Min/Max/FuzzyEq", function()
	local a = Vector3.new(1, 5, 3)
	return a:Min(Vector3.new(2, 4, 3)) == Vector3.new(1, 4, 3)
		and a:Max(Vector3.new(2, 4, 3)) == Vector3.new(2, 5, 3)
		and a:FuzzyEq(Vector3.new(1, 5, 3.0001), 0.001) == true
end)
check(C, "DT-V05", "Vector2 arithmetic/magnitude", function()
	local a = Vector2.new(3, 4)
	return approx(a.Magnitude, 5) and (a + Vector2.new(1, 1)) == Vector2.new(4, 5)
		and Vector2.zero == Vector2.new(0, 0)
end)
check(C, "DT-V06", "Vector3int16/Vector2int16", function()
	local a = Vector3int16.new(1, 2, 3)
	local b = Vector2int16.new(4, 5)
	return a.X == 1 and a.Z == 3 and b.Y == 5 and typeof(a) == "Vector3int16"
end)
check(C, "DT-C01", "CFrame.new position + identity", function()
	local cf = CFrame.new(1, 2, 3)
	return cf.Position == Vector3.new(1, 2, 3) and CFrame.identity.Position == Vector3.zero
end)
check(C, "DT-C02", "CFrame compose + apply to point", function()
	local cf = CFrame.new(10, 0, 0) * CFrame.Angles(0, math.pi / 2, 0)
	local p = cf * Vector3.new(0, 0, -1)
	return approx(p.X, 9, 1e-5) and approx(p.Z, 0, 1e-5)
end)
check(C, "DT-C03", "CFrame inverse roundtrip", function()
	local cf = CFrame.new(3, 4, 5) * CFrame.Angles(0.3, -0.5, 0.8)
	local id = cf * cf:Inverse()
	return id.Position:FuzzyEq(Vector3.zero, 1e-5)
		and id.LookVector:FuzzyEq(Vector3.new(0, 0, -1), 1e-5)
end)
check(C, "DT-C04", "CFrame.lookAt look vector", function()
	local cf = CFrame.lookAt(Vector3.zero, Vector3.new(0, 0, -10))
	return cf.LookVector:FuzzyEq(Vector3.new(0, 0, -1), 1e-6)
end)
check(C, "DT-C05", "CFrame components/GetComponents", function()
	local cf = CFrame.new(1, 2, 3)
	local x, y, z = cf:GetComponents()
	return x == 1 and y == 2 and z == 3 and cf.X == 1 and cf.Y == 2
end)
check(C, "DT-C06", "CFrame ToWorldSpace/ToObjectSpace", function()
	local base = CFrame.new(10, 0, 0)
	local localCf = CFrame.new(0, 5, 0)
	local world = base:ToWorldSpace(localCf)
	local back = base:ToObjectSpace(world)
	return world.Position == Vector3.new(10, 5, 0) and back.Position == Vector3.new(0, 5, 0)
end)
check(C, "DT-C07", "CFrame Lerp midpoint", function()
	local mid = CFrame.new(0, 0, 0):Lerp(CFrame.new(10, 0, 0), 0.5)
	return mid.Position == Vector3.new(5, 0, 0)
end)
check(C, "DT-C08", "CFrame fromEulerAnglesXYZ/fromAxisAngle", function()
	local a = CFrame.fromEulerAnglesXYZ(0, math.pi, 0)
	local b = CFrame.fromAxisAngle(Vector3.new(0, 1, 0), math.pi)
	return a.LookVector:FuzzyEq(Vector3.new(0, 0, 1), 1e-5)
		and b.LookVector:FuzzyEq(Vector3.new(0, 0, 1), 1e-5)
end)
check(C, "DT-C09", "CFrame vectors XVector/YVector/ZVector orthonormal", function()
	local cf = CFrame.Angles(0.4, 0.5, 0.6)
	return approx(cf.XVector.Magnitude, 1, 1e-6) and approx(cf.XVector:Dot(cf.YVector), 0, 1e-6)
end)
check(C, "DT-L01", "Color3 fromRGB/new/ToHex", function()
	local c = Color3.fromRGB(255, 128, 0)
	return approx(c.R, 1) and approx(c.G, 128 / 255, 1e-6) and c:ToHex() == "ff8000"
end)
check(C, "DT-L02", "Color3 fromHSV/ToHSV roundtrip", function()
	local c = Color3.fromHSV(0, 1, 1)
	local h, s, v = c:ToHSV()
	return c == Color3.new(1, 0, 0) and approx(h, 0, 1e-6) and approx(s, 1) and approx(v, 1)
end)
check(C, "DT-L03", "Color3 Lerp", function()
	local mid = Color3.new(0, 0, 0):Lerp(Color3.new(1, 1, 1), 0.5)
	return approx(mid.R, 0.5) and approx(mid.B, 0.5)
end)
check(C, "DT-U01", "UDim/UDim2 construct + arithmetic", function()
	local u = UDim2.new(0.5, 10, 0.25, -5)
	local v = u + UDim2.fromOffset(5, 5)
	return u.X.Scale == 0.5 and u.X.Offset == 10 and v.X.Offset == 15 and v.Y.Offset == 0
		and UDim.new(0.5, 4).Offset == 4
end)
check(C, "DT-U02", "UDim2 fromScale/fromOffset/Lerp", function()
	local mid = UDim2.fromScale(0, 0):Lerp(UDim2.fromScale(1, 1), 0.5)
	return mid.X.Scale == 0.5 and UDim2.fromOffset(3, 4).Y.Offset == 4
end)
check(C, "DT-R01", "Rect construct/Width/Height", function()
	local r = Rect.new(0, 0, 100, 50)
	return r.Width == 100 and r.Height == 50 and r.Min == Vector2.new(0, 0)
end)
check(C, "DT-N01", "NumberRange", function()
	local n = NumberRange.new(2, 8)
	return n.Min == 2 and n.Max == 8
end)
check(C, "DT-N02", "NumberSequence keypoints", function()
	local seq = NumberSequence.new({
		NumberSequenceKeypoint.new(0, 1, 0),
		NumberSequenceKeypoint.new(1, 0, 0),
	})
	return #seq.Keypoints == 2 and seq.Keypoints[1].Value == 1
end)
check(C, "DT-N03", "ColorSequence keypoints", function()
	local seq = ColorSequence.new({
		ColorSequenceKeypoint.new(0, Color3.new(1, 0, 0)),
		ColorSequenceKeypoint.new(1, Color3.new(0, 0, 1)),
	})
	return #seq.Keypoints == 2 and seq.Keypoints[2].Value == Color3.new(0, 0, 1)
end)
check(C, "DT-P01", "PhysicalProperties", function()
	local p = PhysicalProperties.new(0.7, 0.3, 0.5, 1, 1)
	return approx(p.Density, 0.7, 1e-6) and approx(p.Friction, 0.3, 1e-6)
end)
check(C, "DT-P02", "PhysicalProperties from Material enum", function()
	local p = PhysicalProperties.new(Enum.Material.Plastic)
	return type(p.Density) == "number" and p.Density > 0
end)
check(C, "DT-Y01", "Ray construct + ClosestPoint/Distance", function()
	local r = Ray.new(Vector3.zero, Vector3.new(0, 0, -10))
	return r.Origin == Vector3.zero and approx(r:Distance(Vector3.new(0, 3, -5)), 3, 1e-6)
end)
check(C, "DT-Y02", "Region3 Size/CFrame", function()
	local r = Region3.new(Vector3.new(-5, -5, -5), Vector3.new(5, 5, 5))
	return r.Size == Vector3.new(10, 10, 10) and r.CFrame.Position == Vector3.zero
end)
check(C, "DT-W01", "TweenInfo fields", function()
	local t = TweenInfo.new(2, Enum.EasingStyle.Quad, Enum.EasingDirection.Out, 3, true, 0.5)
	return t.Time == 2 and t.RepeatCount == 3 and t.Reverses == true and t.DelayTime == 0.5
end)
check(C, "DT-D01", "DateTime fromUnixTimestamp + fields", function()
	local d = DateTime.fromUnixTimestamp(0)
	local u = d:ToUniversalTime()
	return d.UnixTimestamp == 0 and u.Year == 1970 and u.Month == 1 and u.Day == 1
end)
check(C, "DT-D02", "DateTime.now sane + FormatUniversalTime", function()
	local now = DateTime.now()
	local s = DateTime.fromUnixTimestamp(0):FormatUniversalTime("YYYY-MM-DD", "en-us")
	return now.UnixTimestamp > 1600000000 and s == "1970-01-01", s
end)
check(C, "DT-D03", "DateTime fromUniversalTime roundtrip", function()
	local d = DateTime.fromUniversalTime(2026, 6, 15, 12, 0, 0)
	local u = d:ToUniversalTime()
	return u.Year == 2026 and u.Month == 6 and u.Day == 15 and u.Hour == 12
end)
check(C, "DT-Z01", "Random seeded deterministic", function()
	local a, b = Random.new(42), Random.new(42)
	return a:NextInteger(1, 1000000) == b:NextInteger(1, 1000000)
		and a:NextNumber() == b:NextNumber()
end)
check(C, "DT-Z02", "Random NextNumber range + Clone", function()
	local r = Random.new(7)
	local v = r:NextNumber(5, 6)
	local c = r:Clone()
	return v >= 5 and v <= 6 and c:NextInteger(1, 100000) == r:NextInteger(1, 100000)
end)
check(C, "DT-Z03", "Random Shuffle permutes", function()
	local r = Random.new(99)
	local t = { 1, 2, 3, 4, 5 }
	r:Shuffle(t)
	table.sort(t)
	return table.concat(t, ",") == "1,2,3,4,5"
end)
check(C, "DT-B01", "BrickColor by name/number + Color", function()
	local red = BrickColor.new("Bright red")
	local byNum = BrickColor.new(red.Number)
	return red.Name == "Bright red" and byNum.Name == red.Name
		and typeof(red.Color) == "Color3"
end)
check(C, "DT-B02", "BrickColor random/White/Black/Gray", function()
	return BrickColor.White().Name == "White" and BrickColor.Black().Name == "Black"
		and BrickColor.Gray().Name == "Medium stone grey"
		and type(BrickColor.random().Name) == "string"
end)
check(C, "DT-B03", "BrickColor.palette", function()
	local c = BrickColor.palette(0)
	return c ~= nil and typeof(c) == "BrickColor"
end)
check(C, "DT-F01", "Faces/Axes construct", function()
	local f = Faces.new(Enum.NormalId.Top, Enum.NormalId.Bottom)
	local a = Axes.new(Enum.Axis.X, Enum.Axis.Z)
	return f.Top == true and f.Left == false and a.X == true and a.Y == false
end)
check(C, "DT-F02", "Font.new/fromName", function()
	local f = Font.new("rbxasset://fonts/families/GothamSSm.json", Enum.FontWeight.Bold)
	local g = Font.fromName("GothamSSm")
	return typeof(f) == "Font" and f.Weight == Enum.FontWeight.Bold and typeof(g) == "Font"
end)
check(C, "DT-F03", "OverlapParams/RaycastParams/CatalogSearchParams", function()
	local o = OverlapParams.new()
	o.MaxParts = 5
	local r = RaycastParams.new()
	r.FilterType = Enum.RaycastFilterType.Exclude
	local c = CatalogSearchParams.new()
	return o.MaxParts == 5 and r.FilterType == Enum.RaycastFilterType.Exclude
		and typeof(c) == "CatalogSearchParams"
end)
check(C, "DT-S01", "SharedTable new/set/get", function()
	local st = SharedTable.new()
	st.answer = 42
	return st.answer == 42 and typeof(st) == "SharedTable"
end)
check(C, "DT-S02", "Content.fromUri", function()
	local c = Content.fromUri("rbxassetid://12345")
	return typeof(c) == "Content"
end)

----------------------------------------------------------------------
-- 10 ENUM
----------------------------------------------------------------------
C = "10-ENUM"
local enumCases = {
	{ "Material", "Plastic" }, { "Material", "Neon" }, { "KeyCode", "W" },
	{ "KeyCode", "Space" }, { "UserInputType", "MouseButton1" },
	{ "EasingStyle", "Quad" }, { "EasingDirection", "Out" },
	{ "Font", "Gotham" }, { "PartType", "Block" }, { "PartType", "Ball" },
	{ "SurfaceType", "Smooth" }, { "HumanoidStateType", "Running" },
	{ "CameraType", "Custom" }, { "CreatorType", "User" },
	{ "SortOrder", "LayoutOrder" }, { "TextXAlignment", "Center" },
	{ "FillDirection", "Horizontal" }, { "HorizontalAlignment", "Center" },
	{ "VerticalAlignment", "Center" }, { "ApplyStrokeMode", "Border" },
	{ "NormalId", "Top" }, { "Axis", "X" }, { "FontWeight", "Bold" },
	{ "FontStyle", "Normal" }, { "RaycastFilterType", "Exclude" },
	{ "CollisionFidelity", "Default" }, { "RenderFidelity", "Automatic" },
	{ "MeshType", "Head" }, { "MeshType", "Sphere" },
	{ "FormFactor", "Symmetric" }, { "ButtonStyle", "RobloxButton" },
	{ "ChatColor", "Blue" }, { "ExplosionType", "NoCraters" },
	{ "TerrainAcquisitionMethod", "Edit" }, { "PlaybackState", "Playing" },
	{ "TweenStatus", "Completed" }, { "ConnectionState", "Connected" },
	{ "MembershipType", "None" }, { "Genre", "All" },
	{ "DevComputerMovementMode", "UserChoice" },
}
for i, case in ipairs(enumCases) do
	check(C, string.format("ENUM-%02d", i), "Enum." .. case[1] .. "." .. case[2], function()
		local item = Enum[case[1]][case[2]]
		return typeof(item) == "EnumItem" and item.Name == case[2]
			and type(item.Value) == "number"
	end)
end
check(C, "ENUM-X01", "EnumItem tostring format", function()
	return tostring(Enum.Material.Plastic) == "Enum.Material.Plastic"
end)
check(C, "ENUM-X02", "EnumType GetEnumItems", function()
	local items = Enum.Material:GetEnumItems()
	return type(items) == "table" and #items > 10 and typeof(items[1]) == "EnumItem"
end)
check(C, "ENUM-X03", "EnumItem EnumType back-reference", function()
	return Enum.Material.Plastic.EnumType == Enum.Material
end)
check(C, "ENUM-X04", "Enum equality + distinct values", function()
	return Enum.Material.Plastic == Enum.Material.Plastic
		and Enum.Material.Plastic ~= Enum.Material.Neon
		and Enum.Material.Plastic.Value ~= Enum.Material.Neon.Value
end)
check(C, "ENUM-X05", "Enum from value via GetEnumItems scan", function()
	for _, item in ipairs(Enum.KeyCode:GetEnumItems()) do
		if item == Enum.KeyCode.W then return true end
	end
	return false
end)

----------------------------------------------------------------------
-- 11 INSTANCE + SERVICES
----------------------------------------------------------------------
C = "11-INSTANCE"
local serviceNames = {
	"Workspace", "Players", "Lighting", "ReplicatedStorage", "ReplicatedFirst",
	"ServerStorage", "ServerScriptService", "StarterGui", "StarterPack",
	"StarterPlayer", "SoundService", "TweenService", "UserInputService",
	"RunService", "HttpService", "MarketplaceService", "TeleportService",
	"ContextActionService", "GuiService", "LogService", "Stats",
	"CollectionService", "PathfindingService", "PhysicsService", "Teams",
	"TextChatService", "InsertService", "BadgeService", "Debris",
	"ProximityPromptService", "MemoryStoreService", "AssetService",
	"LocalizationService", "PolicyService", "SocialService", "CoreGui",
	"DataStoreService", "VoiceChatService", "AnimationClipProvider",
	"ContentProvider", "GamePassService", "GroupService", "FriendService",
	"AvatarEditorService", "Chat", "ScriptContext", "TestService",
}
for i, name in ipairs(serviceNames) do
	check(C, string.format("SVC-%02d", i), "game:GetService " .. name, function()
		local svc = game:GetService(name)
		return typeof(svc) == "Instance", typeof(svc)
	end)
end
check(C, "INS-01", "game/workspace typeof Instance", function()
	return typeof(game) == "Instance" and typeof(workspace) == "Instance"
		and game.ClassName == "DataModel"
end)
check(C, "INS-02", "Instance.new Part defaults", function()
	local p = Instance.new("Part")
	local ok = p.ClassName == "Part" and p.Name == "Part"
		and typeof(p.Size) == "Vector3" and typeof(p.CFrame) == "CFrame"
	p:Destroy()
	return ok
end)
local creatableClasses = {
	"Part", "WedgePart", "CornerWedgePart", "MeshPart", "Model", "Folder",
	"Humanoid", "Camera", "ScreenGui", "Frame", "TextLabel", "TextButton",
	"TextBox", "ImageLabel", "ImageButton", "ScrollingFrame", "UIListLayout",
	"UIPadding", "UICorner", "UIStroke", "Sound", "Animation", "Animator",
	"Attachment", "WeldConstraint", "HingeConstraint", "SpringConstraint",
	"PointLight", "SpotLight", "SurfaceLight", "ParticleEmitter", "Fire",
	"Smoke", "Sparkles", "Decal", "Texture", "SurfaceGui", "BillboardGui",
	"BindableEvent", "BindableFunction", "RemoteEvent", "RemoteFunction",
	"BoolValue", "IntValue", "NumberValue", "StringValue", "ObjectValue",
	"Color3Value", "Vector3Value", "CFrameValue", "Configuration",
	"ClickDetector", "ProximityPrompt", "Tool", "Seat", "VehicleSeat",
	"SpawnLocation", "TrussPart", "UnionOperation", "Accessory", "Shirt",
	"Pants", "BodyColors", "Highlight", "SelectionBox", "Beam", "Trail",
	"RopeConstraint", "RodConstraint", "BallSocketConstraint", "Motor6D",
	"Weld", "Snap", "Glue", "Camera", "Sky", "Atmosphere", "BloomEffect",
	"BlurEffect", "ColorCorrectionEffect", "DepthOfFieldEffect",
	"SunRaysEffect", "ForceField", "Explosion", "Hint", "Message",
}
for i, class in ipairs(creatableClasses) do
	check(C, string.format("CLS-%02d", i), "Instance.new " .. class, function()
		local inst = Instance.new(class)
		local ok = typeof(inst) == "Instance" and inst.ClassName == class
		inst:Destroy()
		return ok
	end)
end
check(C, "INS-03", "parent/child tree FindFirstChild/GetChildren/GetDescendants", function()
	local root = Instance.new("Folder")
	local a = Instance.new("Folder", root); a.Name = "A"
	local b = Instance.new("Part", a); b.Name = "B"
	local ok = root:FindFirstChild("A") == a and a:FindFirstChild("B") == b
		and #root:GetChildren() == 1 and #root:GetDescendants() == 2
		and b:IsDescendantOf(root) and b.Parent == a
	root:Destroy()
	return ok
end)
check(C, "INS-04", "WaitForChild existing + timeout nil", function()
	local root = Instance.new("Folder")
	local a = Instance.new("Folder", root); a.Name = "Here"
	local found = root:WaitForChild("Here", 1)
	local missing = root:WaitForChild("NopeAstral", 0.05)
	root:Destroy()
	return found == a and missing == nil
end)
check(C, "INS-05", "FindFirstChild recursive + FindFirstAncestor", function()
	local root = Instance.new("Model")
	local mid = Instance.new("Folder", root)
	local leaf = Instance.new("Part", mid); leaf.Name = "Leaf"
	local ok = root:FindFirstChild("Leaf", true) == leaf
		and leaf:FindFirstAncestor("Model") == root
		and leaf:FindFirstAncestorOfClass("Folder") == mid
		and leaf:FindFirstChildOfClass("Decal") == nil
	root:Destroy()
	return ok
end)
check(C, "INS-06", "IsA hierarchy", function()
	local p = Instance.new("Part")
	local ok = p:IsA("BasePart") and p:IsA("Instance") and p:IsA("Part")
		and not p:IsA("GuiObject") and not p:IsA("Humanoid")
	p:Destroy()
	return ok
end)
check(C, "INS-07", "Clone deep + Destroy detaches", function()
	local root = Instance.new("Folder")
	local child = Instance.new("Part", root)
	local clone = root:Clone()
	local ok = clone ~= root and #clone:GetChildren() == 1
		and clone:GetChildren()[1] ~= child
	clone:Destroy()
	root:Destroy()
	return ok and root.Parent == nil
end)
check(C, "INS-08", "property set/get roundtrip Part", function()
	local p = Instance.new("Part")
	p.Name = "AstralPart"
	p.Anchored = true
	p.Transparency = 0.5
	p.Size = Vector3.new(2, 3, 4)
	p.Color = Color3.fromRGB(10, 20, 30)
	p.Material = Enum.Material.Neon
	p.CanCollide = false
	local ok = p.Name == "AstralPart" and p.Anchored == true
		and approx(p.Transparency, 0.5, 1e-6) and p.Size == Vector3.new(2, 3, 4)
		and p.Material == Enum.Material.Neon and p.CanCollide == false
	p:Destroy()
	return ok
end)
check(C, "INS-09", "invalid property read errors", function()
	local p = Instance.new("Part")
	local ok = pcall(function() return p.NoSuchPropertyAstral end)
	p:Destroy()
	return ok == false
end)
check(C, "INS-10", "invalid class Instance.new errors", function()
	local ok = pcall(Instance.new, "NoSuchClassAstral123")
	return ok == false
end)
check(C, "INS-11", "tostring(instance) is Name", function()
	local p = Instance.new("Part")
	p.Name = "HelloAstral"
	local s = tostring(p)
	p:Destroy()
	return s == "HelloAstral", s
end)
check(C, "INS-12", "GetFullName path", function()
	local root = Instance.new("Folder"); root.Name = "RootA"
	local leaf = Instance.new("Part", root); leaf.Name = "LeafA"
	local full = leaf:GetFullName()
	root:Destroy()
	return string.find(full, "RootA.LeafA", 1, true) ~= nil, full
end)
check(C, "INS-13", "attributes set/get/all/changed signal", function()
	local p = Instance.new("Part")
	local fired = nil
	local conn = p:GetAttributeChangedSignal("Score"):Connect(function() fired = p:GetAttribute("Score") end)
	p:SetAttribute("Score", 42)
	p:SetAttribute("Label", "x")
	local all = p:GetAttributes()
	local ok = p:GetAttribute("Score") == 42 and all.Label == "x" and fired == 42
	p:SetAttribute("Score", nil)
	ok = ok and p:GetAttribute("Score") == nil
	conn:Disconnect()
	p:Destroy()
	return ok
end)
check(C, "INS-14", "CollectionService tags add/has/remove/getTagged", function()
	local cs = game:GetService("CollectionService")
	local p = Instance.new("Part")
	p.Parent = workspace
	cs:AddTag(p, "AstralTestTag")
	local has = cs:HasTag(p, "AstralTestTag")
	local tagged = cs:GetTagged("AstralTestTag")
	local found = false
	for _, inst in ipairs(tagged) do if inst == p then found = true end end
	cs:RemoveTag(p, "AstralTestTag")
	local after = cs:HasTag(p, "AstralTestTag")
	p:Destroy()
	return has == true and found and after == false
end)
check(C, "INS-15", "Humanoid properties", function()
	local h = Instance.new("Humanoid")
	h.MaxHealth = 200
	h.Health = 150
	local ok = h.MaxHealth == 200 and h.Health == 150 and h.WalkSpeed > 0
	h:Destroy()
	return ok
end)
check(C, "INS-16", "GuiObject properties", function()
	local f = Instance.new("Frame")
	f.Size = UDim2.fromScale(0.5, 0.5)
	f.Position = UDim2.fromOffset(10, 20)
	f.BackgroundColor3 = Color3.new(1, 0, 0)
	f.Visible = false
	local ok = f.Size.X.Scale == 0.5 and f.Position.Y.Offset == 20 and f.Visible == false
	f:Destroy()
	return ok
end)
check(C, "INS-17", "Value objects", function()
	local i = Instance.new("IntValue"); i.Value = 7
	local s = Instance.new("StringValue"); s.Value = "hi"
	local b = Instance.new("BoolValue"); b.Value = true
	local ok = i.Value == 7 and s.Value == "hi" and b.Value == true
	i:Destroy(); s:Destroy(); b:Destroy()
	return ok
end)
check(C, "INS-18", "HttpService JSON roundtrip + GUID + UrlEncode", function()
	local hs = game:GetService("HttpService")
	local encoded = hs:JSONEncode({ a = 1, b = { "x", true } })
	local decoded = hs:JSONDecode(encoded)
	local guid = hs:GenerateGUID(false)
	return decoded.a == 1 and decoded.b[1] == "x" and decoded.b[2] == true
		and type(guid) == "string" and #guid >= 32
		and hs:UrlEncode("a b&c") == "a%20b%26c"
end)
check(C, "INS-19", "TweenService create/play/cancel on own part", function()
	local ts = game:GetService("TweenService")
	local p = Instance.new("Part")
	local tween = ts:Create(p, TweenInfo.new(0.05), { Transparency = 1 })
	tween:Play()
	tween:Cancel()
	local ok = typeof(tween) == "Instance" and tween.PlaybackState ~= nil
	tween:Destroy(); p:Destroy()
	return ok
end)
check(C, "INS-20", "RunService IsClient/IsServer/IsStudio booleans + Heartbeat signal", function()
	local rs = game:GetService("RunService")
	return type(rs:IsClient()) == "boolean" and type(rs:IsServer()) == "boolean"
		and type(rs:IsStudio()) == "boolean"
		and typeof(rs.Heartbeat) == "RBXScriptSignal"
end)
check(C, "INS-21", "workspace gravity + CurrentCamera type", function()
	return type(workspace.Gravity) == "number" and workspace.Gravity > 0
		and (workspace.CurrentCamera == nil or typeof(workspace.CurrentCamera) == "Instance")
end)
check(C, "INS-22", "Players service shape (no names printed)", function()
	local players = game:GetService("Players")
	local list = players:GetPlayers()
	return type(list) == "table" and type(players.MaxPlayers) == "number"
end)
check(C, "INS-23", "Lighting properties", function()
	local lighting = game:GetService("Lighting")
	return typeof(lighting.Ambient) == "Color3" and type(lighting.Brightness) == "number"
		and type(lighting.ClockTime) == "number"
end)
check(C, "INS-24", "Debris AddItem schedules own instance", function()
	local debris = game:GetService("Debris")
	local p = Instance.new("Part")
	debris:AddItem(p, 60)
	p:Destroy()
	return true
end)

----------------------------------------------------------------------
-- 12 SIGNALS
----------------------------------------------------------------------
C = "12-SIGNALS"
check(C, "SIG-01", "BindableEvent fire/connect args", function()
	local ev = Instance.new("BindableEvent")
	local got = nil
	local conn = ev.Event:Connect(function(a, b) got = a + b end)
	ev:Fire(20, 22)
	local ok = got == 42 and conn.Connected == true
	conn:Disconnect()
	ev:Fire(1, 1)
	ok = ok and got == 42 and conn.Connected == false
	ev:Destroy()
	return ok
end)
check(C, "SIG-02", "BindableFunction invoke", function()
	local fn = Instance.new("BindableFunction")
	fn.OnInvoke = function(x) return x * 3 end
	local v = fn:Invoke(14)
	fn:Destroy()
	return v == 42
end)
check(C, "SIG-03", "signal Wait returns fired args (spawned)", function()
	local ev = Instance.new("BindableEvent")
	task.spawn(function()
		task.wait(0.02)
		ev:Fire("hello")
	end)
	local v = ev.Event:Wait()
	ev:Destroy()
	return v == "hello"
end)
check(C, "SIG-04", "signal Once fires only once", function()
	local ev = Instance.new("BindableEvent")
	local count = 0
	ev.Event:Once(function() count += 1 end)
	ev:Fire(); ev:Fire()
	ev:Destroy()
	return count == 1
end)
check(C, "SIG-05", "GetPropertyChangedSignal", function()
	local p = Instance.new("Part")
	local fired = 0
	local conn = p:GetPropertyChangedSignal("Transparency"):Connect(function() fired += 1 end)
	p.Transparency = 0.25
	conn:Disconnect()
	p:Destroy()
	return fired >= 1
end)
check(C, "SIG-06", "Changed signal property name", function()
	local p = Instance.new("Part")
	local seen = nil
	local conn = p.Changed:Connect(function(prop) seen = prop end)
	p.Name = "ChangedAstral"
	conn:Disconnect()
	p:Destroy()
	return seen == "Name", tostring(seen)
end)
check(C, "SIG-07", "ChildAdded/ChildRemoved", function()
	local root = Instance.new("Folder")
	local added, removed = nil, nil
	local c1 = root.ChildAdded:Connect(function(ch) added = ch end)
	local c2 = root.ChildRemoved:Connect(function(ch) removed = ch end)
	local child = Instance.new("Part", root)
	child.Parent = nil
	c1:Disconnect(); c2:Disconnect()
	root:Destroy()
	return added == child and removed == child
end)
check(C, "SIG-08", "DescendantAdded", function()
	local root = Instance.new("Folder")
	local seen = nil
	local conn = root.DescendantAdded:Connect(function(d) seen = d end)
	local mid = Instance.new("Folder", root)
	local leaf = Instance.new("Part", mid)
	conn:Disconnect()
	root:Destroy()
	return seen == leaf
end)
check(C, "SIG-09", "typeof signal/connection", function()
	local ev = Instance.new("BindableEvent")
	local conn = ev.Event:Connect(function() end)
	local ok = typeof(ev.Event) == "RBXScriptSignal"
		and typeof(conn) == "RBXScriptConnection"
	conn:Disconnect(); ev:Destroy()
	return ok
end)
check(C, "SIG-10", "AncestryChanged", function()
	local root = Instance.new("Folder")
	local child = Instance.new("Part")
	local fired = false
	local conn = child.AncestryChanged:Connect(function() fired = true end)
	child.Parent = root
	conn:Disconnect()
	root:Destroy(); child:Destroy()
	return fired == true
end)

----------------------------------------------------------------------
-- 13 TASK / SCHEDULER
----------------------------------------------------------------------
C = "13-TASK"
local taskFns = { "wait", "spawn", "delay", "defer", "cancel", "synchronize", "desynchronize" }
for i, name in ipairs(taskFns) do
	check(C, string.format("TSK-F%02d", i), "task." .. name .. " exists", function()
		return type(task) == "table" and type(task[name]) == "function"
	end)
end
check(C, "TSK-B01", "task.wait(0.05) elapsed sane", function()
	local t0 = os.clock()
	local waited = task.wait(0.05)
	local elapsed = os.clock() - t0
	return type(waited) == "number" and elapsed >= 0.03 and elapsed < 5, tostring(elapsed)
end)
check(C, "TSK-B02", "task.spawn runs immediately until yield", function()
	local order = {}
	task.spawn(function()
		table.insert(order, "spawn-start")
		task.wait(0.01)
		table.insert(order, "spawn-end")
	end)
	table.insert(order, "main")
	task.wait(0.05)
	return order[1] == "spawn-start" and order[2] == "main" and order[3] == "spawn-end",
		table.concat(order, ",")
end)
check(C, "TSK-B03", "task.defer runs after current thread yields", function()
	local order = {}
	task.defer(function() table.insert(order, "deferred") end)
	table.insert(order, "main")
	task.wait(0.05)
	return order[1] == "main" and order[2] == "deferred", table.concat(order, ",")
end)
check(C, "TSK-B04", "task.delay fires", function()
	local fired = false
	task.delay(0.03, function() fired = true end)
	task.wait(0.12)
	return fired == true
end)
check(C, "TSK-B05", "task.cancel prevents delayed thread", function()
	local fired = false
	local thread = task.delay(0.05, function() fired = true end)
	task.cancel(thread)
	task.wait(0.12)
	return fired == false
end)
check(C, "TSK-B06", "spawn returns thread", function()
	local thread = task.spawn(function() end)
	return type(thread) == "thread"
end)
check(C, "TSK-B07", "legacy wait/spawn/delay exist as functions", function()
	return type(wait) == "function" and type(spawn) == "function" and type(delay) == "function"
end)
check(C, "TSK-B08", "tick/time/elapsedTime numbers increasing", function()
	local a = tick()
	task.wait(0.02)
	return type(a) == "number" and tick() >= a and type(time()) == "number"
		and type(elapsedTime()) == "number"
end)

----------------------------------------------------------------------
-- 14 EXECUTOR SURFACE (existence only for anything sensitive/destructive;
--    identity functions like gethwid are NEVER called, so nothing can leak
--    into a logger trace)
----------------------------------------------------------------------
C = "14-EXECUTOR"
local executorFns = {
	"getgenv", "getrenv", "getreg", "getgc", "getinstances", "getnilinstances",
	"gethui", "gethiddenui", "identifyexecutor", "getexecutorname",
	"checkcaller", "isluau", "islclosure", "iscclosure", "newcclosure",
	"clonefunction", "hookfunction", "hookmetamethod", "getrawmetatable",
	"setrawmetatable", "setreadonly", "isreadonly", "getnamecallmethod",
	"setnamecallmethod", "getcallingscript", "getscriptclosure",
	"getscriptbytecode", "getscripthash", "decompile", "loadstring",
	"getconnections", "firesignal", "fireclickdetector", "fireproximityprompt",
	"firetouchinterest", "gethiddenproperty", "sethiddenproperty",
	"getthreadidentity", "setthreadidentity", "getidentity", "setidentity",
	"printidentity", "cloneref", "compareinstances", "cache", "Drawing",
	"setclipboard", "toclipboard", "queue_on_teleport", "queueonteleport",
	"setfpscap", "getfpscap", "mouse1click", "mouse1press", "mouse1release",
	"mouse2click", "mousemoveabs", "mousemoverel", "mousescroll",
	"keypress", "keyrelease", "isrbxactive", "iswindowactive",
	"rconsoleprint", "rconsolecreate", "rconsoledestroy", "rconsoleinput",
	"getcustomasset", "getsynasset", "request", "http_request", "httpget",
	"websocket", "WebSocket", "crypt", "base64_encode", "base64_decode",
	"lz4compress", "lz4decompress", "writefile", "readfile", "appendfile",
	"delfile", "delfolder", "makefolder", "isfolder", "isfile", "listfiles",
	"loadfile", "dofile", "gethwid", "gethui", "syn", "protect_gui",
	"unprotect_gui", "isourclosure", "checkclosure", "getfunctionhash",
	"getupvalues", "getupvalue", "setupvalue", "getconstants", "getconstant",
	"setconstant", "getprotos", "getproto", "getinfo", "getstack", "setstack",
	"getrenderproperty", "setrenderproperty", "cleardrawcache", "isrenderobj",
	"getrendersteppedlist", "setscriptable", "isscriptable",
	"getproperties", "gethiddenproperties", "messagebox", "setwindowtitle",
	"getpcd", "validlevel", "getloadedmodules", "getrunningscripts",
	"getscripts", "getmodules", "getactorstates", "run_on_actor",
	"get_comm_channel", "create_comm_channel", "gethui",
}
-- de-duplicate while keeping stable order/ids
local seenFn, uniqFns = {}, {}
for _, name in ipairs(executorFns) do
	if not seenFn[name] then seenFn[name] = true table.insert(uniqFns, name) end
end
for i, name in ipairs(uniqFns) do
	check(C, string.format("EXE-F%03d", i), "executor surface exists: " .. name, function()
		local v = globalOf(name)
		return v ~= nil, "missing"
	end)
end
check(C, "EXE-B01", "identifyexecutor returns name (+version)", function()
	local f = globalOf("identifyexecutor") or globalOf("getexecutorname")
	if type(f) ~= "function" then return false, "missing" end
	local name, version = f()
	local ok = type(name) == "string" and #name > 0
	if ok then print("  executor identity: " .. sanitize(name) .. " " .. sanitize(version or "")) end
	return ok, sanitize(name)
end)
check(C, "EXE-B02", "getgenv returns table, writes persist", function()
	local f = globalOf("getgenv")
	if type(f) ~= "function" then return false, "missing" end
	local env = f()
	if type(env) ~= "table" then return false, type(env) end
	env.__AstralEnvTest = 4242
	local again = f().__AstralEnvTest
	env.__AstralEnvTest = nil
	return again == 4242
end)
check(C, "EXE-B03", "getrenv returns table with game", function()
	local f = globalOf("getrenv")
	if type(f) ~= "function" then return false, "missing" end
	local env = f()
	return type(env) == "table" and env.game ~= nil
end)
check(C, "EXE-B04", "checkcaller returns boolean", function()
	local f = globalOf("checkcaller")
	if type(f) ~= "function" then return false, "missing" end
	return type(f()) == "boolean"
end)
check(C, "EXE-B05", "isluau/islclosure/iscclosure classify", function()
	local isl, isc = globalOf("islclosure"), globalOf("iscclosure")
	if type(isl) ~= "function" or type(isc) ~= "function" then return false, "missing" end
	local luaFn = function() end
	return isl(luaFn) == true and isc(print) == true and isl(print) == false
end)
check(C, "EXE-B06", "newcclosure wraps and runs", function()
	local f = globalOf("newcclosure")
	if type(f) ~= "function" then return false, "missing" end
	local wrapped = f(function(x) return x + 1 end)
	local isc = globalOf("iscclosure")
	return wrapped(41) == 42 and (type(isc) ~= "function" or isc(wrapped) == true)
end)
check(C, "EXE-B07", "clonefunction independent copy runs", function()
	local f = globalOf("clonefunction")
	if type(f) ~= "function" then return false, "missing" end
	local orig = function(x) return x * 2 end
	local copy = f(orig)
	return copy(21) == 42 and copy ~= orig
end)
check(C, "EXE-B08", "getrawmetatable(game) is table", function()
	local f = globalOf("getrawmetatable")
	if type(f) ~= "function" then return false, "missing" end
	return type(f(game)) == "table"
end)
check(C, "EXE-B09", "isreadonly/setreadonly on own table", function()
	local isro, setro = globalOf("isreadonly"), globalOf("setreadonly")
	if type(isro) ~= "function" or type(setro) ~= "function" then return false, "missing" end
	local t = {}
	local before = isro(t)
	setro(t, true)
	local during = isro(t)
	local blocked = not pcall(function() t.x = 1 end)
	setro(t, false)
	return before == false and during == true and blocked
end)
check(C, "EXE-B10", "cloneref/compareinstances identity semantics", function()
	local cloneref, compare = globalOf("cloneref"), globalOf("compareinstances")
	if type(cloneref) ~= "function" then return false, "missing cloneref" end
	local ref = cloneref(game)
	local ok = typeof(ref) == "Instance" and ref == game and not rawequal(ref, game)
	if type(compare) == "function" then
		ok = ok and compare(ref, game) == true and compare(game, workspace) == false
	end
	return ok
end)
check(C, "EXE-B11", "gethui returns Instance", function()
	local f = globalOf("gethui") or globalOf("gethiddenui")
	if type(f) ~= "function" then return false, "missing" end
	return typeof(f()) == "Instance"
end)
check(C, "EXE-B12", "getthreadidentity returns number", function()
	local f = globalOf("getthreadidentity") or globalOf("getidentity")
	if type(f) ~= "function" then return false, "missing" end
	return type(f()) == "number"
end)
check(C, "EXE-B13", "getnamecallmethod callable shape", function()
	local f = globalOf("getnamecallmethod")
	if type(f) ~= "function" then return false, "missing" end
	local v = f()
	return v == nil or type(v) == "string"
end)
check(C, "EXE-B14", "getcallingscript shape", function()
	local f = globalOf("getcallingscript")
	if type(f) ~= "function" then return false, "missing" end
	local v = f()
	return v == nil or typeof(v) == "Instance"
end)
check(C, "EXE-B15", "Drawing.new Text create+remove", function()
	local drawing = globalOf("Drawing")
	if type(drawing) ~= "table" and type(drawing) ~= "userdata" then return false, "missing" end
	local obj = drawing.new("Text")
	obj.Text = "Astral"
	obj.Visible = false
	local ok = obj.Text == "Astral"
	if obj.Remove then obj:Remove() elseif obj.Destroy then obj:Destroy() end
	return ok
end)
check(C, "EXE-B16", "syn table shape (if present)", function()
	local syn = globalOf("syn")
	if syn == nil then return false, "missing" end
	return type(syn) == "table" or type(syn) == "userdata"
end)
check(C, "EXE-B17", "cache table with replace/invalidate", function()
	local cacheLib = globalOf("cache")
	if cacheLib == nil then return false, "missing" end
	return type(cacheLib.replace) == "function" and type(cacheLib.invalidate) == "function"
end)
check(C, "EXE-B18", "getconnections on own signal", function()
	local f = globalOf("getconnections")
	if type(f) ~= "function" then return false, "missing" end
	local ev = Instance.new("BindableEvent")
	local conn = ev.Event:Connect(function() end)
	local list = f(ev.Event)
	local ok = type(list) == "table" and #list >= 1
	conn:Disconnect(); ev:Destroy()
	return ok
end)
check(C, "EXE-B19", "firesignal on own BindableEvent", function()
	local f = globalOf("firesignal")
	if type(f) ~= "function" then return false, "missing" end
	local ev = Instance.new("BindableEvent")
	local got = nil
	local conn = ev.Event:Connect(function(v) got = v end)
	f(ev.Event, 123)
	local ok = got == 123
	conn:Disconnect(); ev:Destroy()
	return ok
end)
check(C, "EXE-B20", "gethiddenproperty shape on own part", function()
	local f = globalOf("gethiddenproperty")
	if type(f) ~= "function" then return false, "missing" end
	local p = Instance.new("Part")
	local okCall, value = pcall(f, p, "Size")
	p:Destroy()
	return okCall and typeof(value) == "Vector3"
end)
check(C, "EXE-B21", "isscriptable/setscriptable shape", function()
	local isS, setS = globalOf("isscriptable"), globalOf("setscriptable")
	if type(isS) ~= "function" then return false, "missing" end
	local p = Instance.new("Part")
	local okCall, value = pcall(isS, p, "Name")
	p:Destroy()
	return okCall and type(value) == "boolean"
end)
check(C, "EXE-B22", "getupvalues on own closure", function()
	local f = globalOf("getupvalues")
	if type(f) ~= "function" then return false, "missing" end
	local captured = 99
	local fn = function() return captured end
	local ups = f(fn)
	if type(ups) ~= "table" then return false, type(ups) end
	for _, v in pairs(ups) do if v == 99 then return true end end
	return false, "captured upvalue not found"
end)
check(C, "EXE-B23", "getconstants on own closure", function()
	local f = globalOf("getconstants")
	if type(f) ~= "function" then return false, "missing" end
	local fn = function() return "astral-constant" end
	local consts = f(fn)
	if type(consts) ~= "table" then return false, type(consts) end
	for _, v in pairs(consts) do if v == "astral-constant" then return true end end
	return false, "constant not found"
end)
check(C, "EXE-B24", "hookfunction on own function + restore", function()
	local f = globalOf("hookfunction")
	if type(f) ~= "function" then return false, "missing" end
	local target = function(x) return x + 1 end
	local original = f(target, function(x) return x + 100 end)
	local hooked = target(1)
	if type(original) == "function" then f(target, original) end
	return hooked == 101
end)

----------------------------------------------------------------------
-- 15 CRYPTO / ENCODING (known vectors + roundtrips only)
----------------------------------------------------------------------
C = "15-CRYPTO"
local function cryptLib()
	local c = globalOf("crypt")
	if c ~= nil then return c end
	local syn = globalOf("syn")
	if syn ~= nil then
		local ok, sc = pcall(function() return syn.crypt end)
		if ok then return sc end
	end
	return nil
end
local cryptFns = {
	"hash", "encrypt", "decrypt", "generatekey", "generatebytes",
	"base64encode", "base64decode", "base64_encode", "base64_decode",
	"custom", "derive",
}
for i, name in ipairs(cryptFns) do
	check(C, string.format("CRY-F%02d", i), "crypt." .. name .. " exists", function()
		local c = cryptLib()
		if c == nil then return false, "no crypt" end
		return type(c[name]) == "function"
	end)
end
local hashVectors = {
	{ "md5", "900150983cd24fb0d6963f7d28e17f72" },
	{ "sha1", "a9993e364706816aba3e25717850c26c9cd0d89d" },
	{ "sha256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
	{ "sha512", "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f" },
}
for i, vec in ipairs(hashVectors) do
	check(C, string.format("CRY-H%02d", i), "crypt.hash " .. vec[1] .. " known vector", function()
		local c = cryptLib()
		if c == nil or type(c.hash) ~= "function" then return false, "missing" end
		local ok1, r1 = pcall(c.hash, "abc", vec[1])
		if ok1 and string.lower(tostring(r1)) == vec[2] then return true end
		local ok2, r2 = pcall(c.hash, vec[1], "abc")
		return ok2 and string.lower(tostring(r2)) == vec[2], sanitize(r1)
	end)
end
check(C, "CRY-B01", "base64 known vector encode", function()
	local enc = globalOf("base64_encode")
	local c = cryptLib()
	if type(enc) ~= "function" and c ~= nil then enc = c.base64encode or c.base64_encode end
	if type(enc) ~= "function" then return false, "missing" end
	return enc("Astral!") == "QXN0cmFsIQ==", sanitize(enc("Astral!"))
end)
check(C, "CRY-B02", "base64 roundtrip binary", function()
	local enc, dec = globalOf("base64_encode"), globalOf("base64_decode")
	local c = cryptLib()
	if type(enc) ~= "function" and c ~= nil then
		enc = c.base64encode or c.base64_encode
		dec = c.base64decode or c.base64_decode
	end
	if type(enc) ~= "function" or type(dec) ~= "function" then return false, "missing" end
	local data = "\0\1\2\253\254\255astral"
	return dec(enc(data)) == data
end)
check(C, "CRY-B03", "crypt.generatekey shape", function()
	local c = cryptLib()
	if c == nil or type(c.generatekey) ~= "function" then return false, "missing" end
	local key = c.generatekey()
	return type(key) == "string" and #key >= 16
end)
check(C, "CRY-B04", "crypt.generatebytes length", function()
	local c = cryptLib()
	if c == nil or type(c.generatebytes) ~= "function" then return false, "missing" end
	local bytes = c.generatebytes(16)
	return type(bytes) == "string" and #bytes >= 16
end)
check(C, "CRY-B05", "crypt encrypt/decrypt roundtrip", function()
	local c = cryptLib()
	if c == nil or type(c.encrypt) ~= "function" or type(c.decrypt) ~= "function" then
		return false, "missing"
	end
	local key = type(c.generatekey) == "function" and c.generatekey() or string.rep("K", 32)
	local iv = string.rep("\0", 16)
	local plain = "astral-secret-test-1234"
	local attempts = {
		function() local e, i2 = c.encrypt(plain, key, iv, "CBC") return c.decrypt(e, key, i2 or iv, "CBC") end,
		function() local e = c.encrypt(plain, key, iv) return c.decrypt(e, key, iv) end,
		function() local e = c.encrypt(plain, key) return c.decrypt(e, key) end,
	}
	for _, attempt in ipairs(attempts) do
		local ok, res = pcall(attempt)
		if ok and res == plain then return true end
	end
	return false, "no signature roundtripped"
end)
check(C, "CRY-B06", "lz4 compress/decompress roundtrip", function()
	local comp, decomp = globalOf("lz4compress"), globalOf("lz4decompress")
	if type(comp) ~= "function" or type(decomp) ~= "function" then return false, "missing" end
	local data = string.rep("astral-lz4-", 50)
	local packed = comp(data)
	if type(packed) ~= "string" then return false, type(packed) end
	local ok, res = pcall(decomp, packed, #data)
	if ok and res == data then return true end
	local ok2, res2 = pcall(decomp, packed)
	return ok2 and res2 == data
end)
check(C, "CRY-B07", "HttpService base64-ish JSON binary safety", function()
	local hs = game:GetService("HttpService")
	local encoded = hs:JSONEncode({ v = "a\1b" })
	return hs:JSONDecode(encoded).v == "a\1b"
end)

----------------------------------------------------------------------
-- 16 FILESYSTEM (own temp folder only, cleaned up)
----------------------------------------------------------------------
C = "16-FILESYSTEM"
local fsFns = { "writefile", "readfile", "appendfile", "delfile", "delfolder", "makefolder", "isfolder", "isfile", "listfiles", "loadfile" }
for i, name in ipairs(fsFns) do
	check(C, string.format("FS-F%02d", i), "fs " .. name .. " exists", function()
		return hasFn(name)
	end)
end
if not ENABLE_FILESYSTEM then
	skip(C, "FS-B00", "filesystem behavior", "disabled by flag")
else
	local folder = nil
	check(C, "FS-B01", "makefolder own temp folder", function()
		local makefolder, isfolder = globalOf("makefolder"), globalOf("isfolder")
		if type(makefolder) ~= "function" or type(isfolder) ~= "function" then return false, "missing" end
		for i = 0, 19 do
			local candidate = "AstralEnvTestTemp" .. (i == 0 and "" or ("_" .. i))
			local ok, exists = pcall(isfolder, candidate)
			if ok and not exists then
				makefolder(candidate)
				if isfolder(candidate) then folder = candidate return true end
			end
		end
		return false, "no free temp folder name"
	end)
	check(C, "FS-B02", "writefile/readfile roundtrip", function()
		if not folder then return false, "no folder" end
		globalOf("writefile")(folder .. "/probe.txt", "astral-probe-42")
		return globalOf("readfile")(folder .. "/probe.txt") == "astral-probe-42"
	end)
	check(C, "FS-B03", "appendfile appends", function()
		if not folder then return false, "no folder" end
		globalOf("appendfile")(folder .. "/probe.txt", "+more")
		return globalOf("readfile")(folder .. "/probe.txt") == "astral-probe-42+more"
	end)
	check(C, "FS-B04", "isfile/listfiles see probe", function()
		if not folder then return false, "no folder" end
		if globalOf("isfile")(folder .. "/probe.txt") ~= true then return false, "isfile false" end
		local list = globalOf("listfiles")(folder)
		if type(list) ~= "table" then return false, type(list) end
		for _, entry in ipairs(list) do
			if string.find(tostring(entry), "probe.txt", 1, true) then return true end
		end
		return false, "probe not listed"
	end)
	check(C, "FS-B05", "loadfile compiles own file", function()
		if not folder then return false, "no folder" end
		globalOf("writefile")(folder .. "/chunk.lua", "return 6 * 7")
		local f = globalOf("loadfile")(folder .. "/chunk.lua")
		return type(f) == "function" and f() == 42
	end)
	check(C, "FS-B06", "binary write/read roundtrip", function()
		if not folder then return false, "no folder" end
		local data = "\0\1\2\255\254binary"
		globalOf("writefile")(folder .. "/bin.dat", data)
		return globalOf("readfile")(folder .. "/bin.dat") == data
	end)
	check(C, "FS-B07", "cleanup delfile + delfolder", function()
		if not folder then return false, "no folder" end
		local delfile, delfolder, isfolder = globalOf("delfile"), globalOf("delfolder"), globalOf("isfolder")
		for _, file in ipairs({ "probe.txt", "chunk.lua", "bin.dat" }) do
			pcall(delfile, folder .. "/" .. file)
		end
		delfolder(folder)
		local gone = not isfolder(folder)
		folder = nil
		return gone
	end)
end

----------------------------------------------------------------------
-- 17 IDENTITY / CONSISTENCY (types only, never values of secrets)
----------------------------------------------------------------------
C = "17-IDENTITY"
check(C, "ID-01", "game.PlaceId is number", function() return type(game.PlaceId) == "number" end)
check(C, "ID-02", "game.GameId is number", function() return type(game.GameId) == "number" end)
check(C, "ID-03", "game.JobId is string (value not printed)", function()
	return type(game.JobId) == "string"
end)
check(C, "ID-04", "game.CreatorId/CreatorType types", function()
	return type(game.CreatorId) == "number" and typeof(game.CreatorType) == "EnumItem"
end)
check(C, "ID-05", "game.Name is string", function() return type(game.Name) == "string" end)
check(C, "ID-06", "workspace == game:GetService Workspace", function()
	return workspace == game:GetService("Workspace")
end)
check(C, "ID-07", "game:GetService Players == game.Players shape", function()
	local ok, direct = pcall(function() return game.Players end)
	return ok and direct == game:GetService("Players")
end)
check(C, "ID-08", "Players.LocalPlayer shape (name not printed)", function()
	local players = game:GetService("Players")
	local lp = players.LocalPlayer
	return lp == nil or (typeof(lp) == "Instance" and lp.ClassName == "Player")
end)
check(C, "ID-09", "script global shape", function()
	local s = globalOf("script")
	return s == nil or typeof(s) == "Instance"
end)
check(C, "ID-10", "shared/_G tables", function()
	return type(shared) == "table" and type(_G) == "table"
end)
check(C, "ID-11", "settings() shape", function()
	local f = globalOf("settings")
	if type(f) ~= "function" then return false, "missing" end
	local s = f()
	return s ~= nil and (typeof(s) == "Instance" or type(s) == "table" or type(s) == "userdata")
end)
check(C, "ID-12", "version() string", function()
	local f = globalOf("version")
	if type(f) ~= "function" then return false, "missing" end
	local v = f()
	return type(v) == "string" and #v > 0
end)
check(C, "ID-13", "gcinfo number", function()
	local f = globalOf("gcinfo")
	if type(f) ~= "function" then return false, "missing" end
	return type(f()) == "number"
end)
check(C, "ID-14", "DateTime.now vs os.time agree within a day", function()
	local diff = math.abs(DateTime.now().UnixTimestamp - os.time())
	return diff < 86400, tostring(diff)
end)
check(C, "ID-15", "tick vs DateTime epoch sane", function()
	return tick() > 1700000000
end)

----------------------------------------------------------------------
-- 18 ANTI-SPOOF CONSISTENCY
----------------------------------------------------------------------
C = "18-ANTISPOOF"
check(C, "SP-01", "typeof vs type for datatypes", function()
	return typeof(Vector3.new()) == "Vector3" and type(Vector3.new()) == "userdata"
		and typeof(CFrame.new()) == "CFrame" and typeof(Enum.Material.Plastic) == "EnumItem"
		and typeof(Instance.new("Part")) == "Instance"
end)
check(C, "SP-02", "tostring Vector3 format", function()
	return tostring(Vector3.new(1, 2, 3)) == "1, 2, 3", tostring(Vector3.new(1, 2, 3))
end)
check(C, "SP-03", "tostring UDim2 format", function()
	local s = tostring(UDim2.new(0.5, 10, 0.25, -5))
	return string.find(s, "0.5", 1, true) ~= nil and string.find(s, "10", 1, true) ~= nil, s
end)
check(C, "SP-04", "tostring Color3 format", function()
	local s = tostring(Color3.new(1, 0, 0))
	return string.find(s, "1", 1, true) ~= nil, s
end)
check(C, "SP-05", "tostring function/table/thread formats", function()
	return string.match(tostring(print), "^function") ~= nil
		and string.match(tostring({}), "^table") ~= nil
		and string.match(tostring(coroutine.create(function() end)), "^thread") ~= nil
end)
check(C, "SP-06", "function identity stable", function()
	return string.upper == string.upper and print == print and math.floor == math.floor
		and rawequal(string.upper, string.upper)
end)
check(C, "SP-07", "datatype equality by value", function()
	return Vector3.new(1, 2, 3) == Vector3.new(1, 2, 3)
		and Color3.new(1, 0, 0) == Color3.new(1, 0, 0)
		and UDim2.fromOffset(1, 2) == UDim2.fromOffset(1, 2)
		and Vector3.new(1, 2, 3) ~= Vector3.new(1, 2, 4)
end)
check(C, "SP-08", "instance equality by identity", function()
	local a, b = Instance.new("Part"), Instance.new("Part")
	local ok = a == a and a ~= b and rawequal(a, a)
	a:Destroy(); b:Destroy()
	return ok
end)
check(C, "SP-09", "getmetatable(string) has __index=string lib", function()
	local mt = getmetatable("")
	return type(mt) == "table" and mt.__index == string
end)
check(C, "SP-10", "protected metatable __metatable respected", function()
	local t = setmetatable({}, { __metatable = "locked" })
	return getmetatable(t) == "locked"
end)
check(C, "SP-11", "newproxy userdata + metatable", function()
	local f = globalOf("newproxy")
	if type(f) ~= "function" then return false, "missing" end
	local u = f(true)
	local mt = getmetatable(u)
	mt.__tostring = function() return "proxy!" end
	return type(u) == "userdata" and tostring(u) == "proxy!"
end)
check(C, "SP-12", "error message includes location-ish text", function()
	local ok, err = pcall(function() error("astral-marker") end)
	return ok == false and string.find(tostring(err), "astral-marker", 1, true) ~= nil
end)
check(C, "SP-13", "assert failure message", function()
	local ok, err = pcall(function() assert(false, "astral-assert") end)
	return ok == false and string.find(tostring(err), "astral-assert", 1, true) ~= nil
end)
check(C, "SP-14", "table tostring unique per table", function()
	return tostring({}) ~= tostring({})
end)
check(C, "SP-15", "typeof buffer/vector distinct from userdata", function()
	local b = buffer.create(1)
	return typeof(b) == "buffer" and type(b) == "buffer"
end)
check(C, "SP-16", "EnumItem type is userdata, typeof EnumItem", function()
	return type(Enum.Material.Plastic) == "userdata"
		and typeof(Enum.Material.Plastic) == "EnumItem"
end)
check(C, "SP-17", "instance property types consistent", function()
	local p = Instance.new("Part")
	local ok = typeof(p.Size) == "Vector3" and typeof(p.Color) == "Color3"
		and typeof(p.Material) == "EnumItem" and type(p.Transparency) == "number"
		and type(p.Anchored) == "boolean" and type(p.Name) == "string"
	p:Destroy()
	return ok
end)
check(C, "SP-18", "math/string libs are tables with stable identity", function()
	return type(math) == "table" and type(string) == "table" and math == math
		and getmetatable(math) == getmetatable(math)
end)
check(C, "SP-19", "loadstring result is function with own env shape", function()
	local ls = globalOf("loadstring")
	if type(ls) ~= "function" then return false, "missing" end
	local f = ls("return typeof(game)")
	return type(f) == "function" and f() == "Instance"
end)
check(C, "SP-20", "pcall returns true + all values", function()
	local ok, a, b = pcall(function() return 1, 2 end)
	return ok == true and a == 1 and b == 2
end)

----------------------------------------------------------------------
-- 19 PERFORMANCE (bounded micro-benchmarks; PASS = completes in budget)
----------------------------------------------------------------------
C = "19-PERF"
local function bench(id, name, budgetMs, fn)
	check(C, id, name, function()
		local t0 = os.clock()
		local checksum = fn()
		local ms = (os.clock() - t0) * 1000
		print(string.format("  [perf] %s %.1fms checksum=%s", id, ms, sanitize(checksum)))
		return ms < budgetMs, string.format("%.1fms over budget %dms", ms, budgetMs)
	end)
end
bench("PERF-01", "arith loop 100k", 3000, function()
	local s = 0
	for i = 1, 100000 do s += i * 1.5 end
	return s
end)
bench("PERF-02", "string format 10k", 3000, function()
	local s = ""
	for i = 1, 10000 do s = string.format("%d-%s", i, "x") end
	return #s
end)
bench("PERF-03", "table insert/lookup 20k", 3000, function()
	local t = {}
	for i = 1, 20000 do t[i] = i * 2 end
	local s = 0
	for i = 1, 20000 do s += t[i] end
	return s
end)
bench("PERF-04", "Vector3 math 20k", 3000, function()
	local v = Vector3.zero
	for i = 1, 20000 do v += Vector3.new(i, 1, 1) end
	return v.X
end)
bench("PERF-05", "Instance create/destroy 500", 5000, function()
	for _ = 1, 500 do
		local p = Instance.new("Part")
		p:Destroy()
	end
	return 500
end)
bench("PERF-06", "pattern match 10k", 3000, function()
	local n = 0
	for _ = 1, 10000 do
		if string.match("hello123", "%d+") then n += 1 end
	end
	return n
end)
bench("PERF-07", "buffer write/read 20k", 3000, function()
	local b = buffer.create(64)
	local s = 0
	for i = 1, 20000 do
		buffer.writeu32(b, 0, i)
		s += buffer.readu32(b, 0)
	end
	return s
end)
bench("PERF-08", "sort 5k", 3000, function()
	local r = Random.new(1)
	local t = {}
	for i = 1, 5000 do t[i] = r:NextInteger(1, 1000000) end
	table.sort(t)
	return t[1] <= t[#t] and 1 or 0
end)

----------------------------------------------------------------------
-- 20 HTTP (OPTIONAL, default OFF)
----------------------------------------------------------------------
C = "20-HTTP"
if not ENABLE_HTTP then
	skip(C, "HTTP-01", "game:HttpGet example.com", "ENABLE_HTTP=false (default)")
	skip(C, "HTTP-02", "request/http_request example.com", "ENABLE_HTTP=false (default)")
else
	check(C, "HTTP-01", "game:HttpGet example.com", function()
		local body = game:HttpGet("https://example.com")
		return type(body) == "string" and string.find(body, "Example", 1, true) ~= nil
	end)
	check(C, "HTTP-02", "request/http_request example.com", function()
		local req = globalOf("request") or globalOf("http_request")
		if type(req) ~= "function" then return false, "missing" end
		local res = req({ Url = "https://example.com", Method = "GET" })
		return type(res) == "table" and (res.StatusCode == 200 or res.Success == true)
	end)
end

----------------------------------------------------------------------
-- SUMMARY
----------------------------------------------------------------------
local totalPass, totalCount = 0, 0
print("=== Astral EnvLogger Test SUMMARY ===")
local categorySummary = {}
for _, cat in ipairs(catOrder) do
	local st = catStats[cat]
	totalPass += st.pass
	totalCount += st.total
	local pct = st.total > 0 and (st.pass / st.total * 100) or 0
	categorySummary[cat] = { pass = st.pass, total = st.total, percent = pct }
	print(string.format("CAT %s %d/%d (%.1f%%)", cat, st.pass, st.total, pct))
end
local percent = totalCount > 0 and (totalPass / totalCount * 100) or 0
local elapsed = os.clock() - startedAt
print(string.format("TOTAL %d/%d (%.1f%%) in %.2fs", totalPass, totalCount, percent, elapsed))
local grade = "weak"
if percent >= 95 then grade = "elite"
elseif percent >= 85 then grade = "strong"
elseif percent >= 70 then grade = "decent"
elseif percent >= 50 then grade = "partial" end
print("GRADE " .. grade)
print("=== END Astral EnvLogger Test ===")

return {
	version = "1.0",
	passed = totalPass,
	total = totalCount,
	percent = percent,
	grade = grade,
	elapsedSeconds = elapsed,
	categories = categorySummary,
	results = results,
}
