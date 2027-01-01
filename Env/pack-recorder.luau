-- Arena Env pack recorder (Luau): Stage A/C boundary capture for VM
-- packs that never hand a runner to loadstring. The pack computes its
-- own keys; spies sit where it must cross the environment boundary --
-- assembled constants (string.char/table.concat/buffer.readstring),
-- global lookups (getfenv/getgenv), loadstring/load chunks and blob
-- arguments, error codes, and payload prints. Everything captured is
-- labelled partial capture, never recovered source. Runs only inside
-- the isolated Luau worker (bubblewrap, no network) after token-guard.
local target = __arena_target
local compile = __arena_compile
-- The VM globals table is readonly; like ArenaEnv, build a writable
-- environment copy and setfenv the target into it. Every global the
-- pack resolves then comes from this table, spies included.
local base = getfenv(0)
local env = {}
for _, key in ipairs({ "assert", "error", "ipairs", "next", "pairs", "pcall", "xpcall",
	"select", "tonumber", "tostring", "type", "unpack", "rawequal", "rawget", "rawset",
	"getmetatable", "setmetatable", "getfenv", "setfenv", "math", "string", "table",
	"coroutine", "utf8", "bit32", "buffer", "debug", "os", "print", "warn",
	"loadstring", "load", "gcinfo", "collectgarbage", "require", "_VERSION" }) do
	env[key] = base[key]
end
env._G = env

local events, prints, constants = {}, {}, {}
local constantSeen, constantsSuppressed = {}, 0
-- Why constants were suppressed, per boundary kind and reason, plus a
-- bounded metadata sample of binary captures (kind/bytes/printable
-- ratio only, never the bytes). A pack whose constant pool crosses
-- the boundary still-encoded shows up here instead of as a bare
-- suppressed count with no diagnosis.
local suppressedByKind, suppressedByReason, binaryConstants = {}, {}, {}
local printCalls, printSuppressed = 0, 0
local artifacts = {}

local function event(kind, detail)
	if #events < 512 then
		events[#events + 1] = kind .. " " .. tostring(detail or "")
	end
end

local function suppressConstant(kind, reason, value, printableRatio)
	constantsSuppressed += 1
	suppressedByKind[kind] = (suppressedByKind[kind] or 0) + 1
	suppressedByReason[reason] = (suppressedByReason[reason] or 0) + 1
	if reason == "binary" and #binaryConstants < 32 then
		binaryConstants[#binaryConstants + 1] = {
			kind = kind, bytes = #value,
			printable = math.floor(printableRatio * 1000) / 1000,
		}
	end
end

local function constant(kind, value)
	if type(value) ~= "string" then return end
	if #value < 2 then return end
	if constantSeen[value] then return end
	constantSeen[value] = true
	if #value > 4096 then
		suppressConstant(kind, "too-long", value, 0)
		return
	end
	-- Binary constant payloads (packed numbers read as strings) are
	-- noise, not names; keep only mostly-printable captures, but
	-- record that the binary ones crossed and where.
	local printable = 0
	for i = 1, #value do
		local byte = string.byte(value, i)
		if byte >= 32 and byte < 127 then printable += 1 end
	end
	if printable / #value < 0.9 then
		suppressConstant(kind, "binary", value, printable / #value)
		return
	end
	if #constants >= 512 then
		suppressConstant(kind, "cap", value, printable / #value)
		return
	end
	constants[#constants + 1] = value
	event("constant", kind .. " " .. string.sub(value, 1, 120))
end

local realPrint, realError = print, error
local realChar, realConcat = string.char, table.concat

local function artifact(kind, data)
	if type(data) ~= "string" or #data == 0 or #data > 2 * 1024 * 1024 then return end
	artifacts[#artifacts + 1] = { kind = kind, data = data }
	event("artifact", kind .. " bytes=" .. #data)
end

-- Generic recording proxy for Roblox surface a pack may drive or
-- fingerprint. Arithmetic/comparison answer neutral values so guard
-- arithmetic continues instead of dying on a type error; every access
-- is named in events.
local proxyMt
local function proxy(name)
	return setmetatable({ __arena_name = name }, proxyMt)
end
proxyMt = {
	__index = function(self, key)
		event("proxy-get", self.__arena_name .. "." .. tostring(key))
		if key == "GetService" then
			return function(_, service)
				event("getservice", service)
				return proxy(tostring(service))
			end
		end
		if key == "Wait" then
			return function() return 0 end
		end
		if key == "X" or key == "Y" or key == "Z" or key == "Magnitude" or key == "Scale"
			or key == "Offset" or key == "Value" or key == "Length" or key == "Width"
			or key == "Height" or key == "Transparency" or key == "Reflectance" then
			return 0
		end
		if key == "Anchored" or key == "CanCollide" or key == "Enabled" or key == "Visible"
			or key == "Archivable" or key == "Locked" then
			return false
		end
		if key == "GetComponents" or key == "components" then
			return function() return 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1 end
		end
		if key == "ToEulerAnglesXYZ" or key == "ToOrientation" or key == "ToAxisAngle" then
			return function() return 0, 0, 0 end
		end
		if key == "Dot" then
			return function() return 0 end
		end
		if key == "Inverse" or key == "Lerp" or key == "Unit" or key == "Cross"
			or key == "Position" or key == "LookVector" or key == "RightVector"
			or key == "UpVector" or key == "Size" or key == "CFrame" or key == "Velocity" then
			return proxy(self.__arena_name .. "." .. tostring(key))
		end
		if key == "Connect" then
			return function(_, fn)
				event("connect", self.__arena_name)
				return proxy(self.__arena_name .. ".Connection")
			end
		end
		-- Typed answers for members whose real type is known: a proxy
		-- is truthy and tostring()s to a name, so returning one where
		-- the client returns a boolean/string/number turns guard
		-- arithmetic into type errors (compare string < number) that
		-- say nothing about the pack. Unknown members stay proxies.
		if key == "Name" then
			return string.match(self.__arena_name, "([^%.:]+)$") or self.__arena_name
		end
		if key == "IsA" then
			return function(_, className)
				local own = string.match(self.__arena_name, "^Instance:(.+)$")
					or string.match(self.__arena_name, "^([^%.]+)")
				return own == className or className == "Instance"
			end
		end
		if key == "IsDescendantOf" then
			return function() return false end
		end
		if key == "GetFullName" then
			return function() return self.__arena_name end
		end
		if key == "GetAttribute" then
			return function(_, attr) return rawget(self, "__arena_attr_" .. tostring(attr)) end
		end
		if key == "SetAttribute" then
			return function(_, attr, value)
				rawset(self, "__arena_attr_" .. tostring(attr), value)
			end
		end
		return proxy(self.__arena_name .. "." .. tostring(key))
	end,
	__newindex = function(self, key, value)
		event("proxy-set", self.__arena_name .. "." .. tostring(key))
		rawset(self, key, value)
	end,
	__call = function(self, ...)
		event("proxy-call", self.__arena_name)
		-- Unknown method results stay proxies even when the real
		-- method returns a number: the recorder does not know the
		-- value, and a fabricated 0 fed into a key schedule decodes
		-- garbage downstream, while the proxy's neutral arithmetic
		-- and comparisons let the pack keep crossing the boundary.
		-- Methods the recorder actually models (Path2D geometry)
		-- return their computed typed values instead.
		return proxy(self.__arena_name .. "()")
	end,
	__tostring = function(self) return self.__arena_name end,
	__add = function(self) return proxy(self.__arena_name) end,
	__sub = function(self) return proxy(self.__arena_name) end,
	__mul = function(self) return proxy(self.__arena_name) end,
	__div = function(self) return proxy(self.__arena_name) end,
	__mod = function() return 0 end,
	__pow = function() return 0 end,
	__unm = function() return 0 end,
	__eq = function() return false end,
	__lt = function() return false end,
	__le = function() return false end,
	__len = function() return 0 end,
	__concat = function(_, other) return tostring(other) end,
}

-- Roblox value types with real fields and arithmetic. Guards that
-- fingerprint geometry (Path2D curves are the documented case) read
-- back components and compare numbers; a generic proxy answers those
-- reads with proxies/strings and the run dies on a type error that
-- is the recorder's fidelity gap, not the pack's behaviour. Each
-- value carries an __arena_type tag typeof() reports, like the
-- client. Scale components are carried exactly; curve length/bounds
-- are computed in offset space (no parent size exists here), which
-- is exact for offset-only points and labelled approximate in code.
local function num(value) return type(value) == "number" and value or 0 end

local udimMt = { __index = function(self, key)
	if key == "__arena_type" then return "UDim" end
	return nil
end }
local function newUDim(scale, offset)
	return setmetatable({ Scale = num(scale), Offset = num(offset) }, udimMt)
end

local udim2Mt
local function newUDim2(xScale, xOffset, yScale, yOffset)
	return setmetatable({
		X = newUDim(xScale, xOffset), Y = newUDim(yScale, yOffset),
	}, udim2Mt)
end
udim2Mt = {
	__index = function(self, key)
		if key == "__arena_type" then return "UDim2" end
		if key == "Width" then return rawget(self, "X") end
		if key == "Height" then return rawget(self, "Y") end
		if key == "Lerp" then
			return function(_, other, alpha)
				alpha = num(alpha)
				local function mix(a, b) return a + (b - a) * alpha end
				return newUDim2(
					mix(self.X.Scale, other.X.Scale), mix(self.X.Offset, other.X.Offset),
					mix(self.Y.Scale, other.Y.Scale), mix(self.Y.Offset, other.Y.Offset))
			end
		end
		return nil
	end,
	__add = function(a, b)
		return newUDim2(a.X.Scale + b.X.Scale, a.X.Offset + b.X.Offset,
			a.Y.Scale + b.Y.Scale, a.Y.Offset + b.Y.Offset)
	end,
	__sub = function(a, b)
		return newUDim2(a.X.Scale - b.X.Scale, a.X.Offset - b.X.Offset,
			a.Y.Scale - b.Y.Scale, a.Y.Offset - b.Y.Offset)
	end,
	__unm = function(a)
		return newUDim2(-a.X.Scale, -a.X.Offset, -a.Y.Scale, -a.Y.Offset)
	end,
	__eq = function(a, b)
		return a.X.Scale == b.X.Scale and a.X.Offset == b.X.Offset
			and a.Y.Scale == b.Y.Scale and a.Y.Offset == b.Y.Offset
	end,
	__tostring = function(self)
		return string.format("{%g, %g}, {%g, %g}",
			self.X.Scale, self.X.Offset, self.Y.Scale, self.Y.Offset)
	end,
}
local function asUDim2(value)
	if type(value) == "table" and rawget(value, "X") and rawget(value, "Y") then
		return newUDim2(value.X.Scale, value.X.Offset, value.Y.Scale, value.Y.Offset)
	end
	return newUDim2(0, 0, 0, 0)
end

local vector2Mt, vector3Mt
local function newVector2(x, y)
	return setmetatable({ X = num(x), Y = num(y) }, vector2Mt)
end
vector2Mt = {
	__index = function(self, key)
		if key == "__arena_type" then return "Vector2" end
		if key == "Magnitude" then return math.sqrt(self.X ^ 2 + self.Y ^ 2) end
		if key == "Unit" then
			local m = math.sqrt(self.X ^ 2 + self.Y ^ 2)
			return m > 0 and newVector2(self.X / m, self.Y / m) or newVector2(0, 0)
		end
		if key == "Dot" then return function(_, o) return self.X * o.X + self.Y * o.Y end end
		if key == "Cross" then return function(_, o) return self.X * o.Y - self.Y * o.X end end
		if key == "Lerp" then
			return function(_, o, a)
				a = num(a)
				return newVector2(self.X + (o.X - self.X) * a, self.Y + (o.Y - self.Y) * a)
			end
		end
		return nil
	end,
	__add = function(a, b) return newVector2(a.X + b.X, a.Y + b.Y) end,
	__sub = function(a, b) return newVector2(a.X - b.X, a.Y - b.Y) end,
	__mul = function(a, b)
		if type(a) == "number" then return newVector2(a * b.X, a * b.Y) end
		if type(b) == "number" then return newVector2(a.X * b, a.Y * b) end
		return newVector2(a.X * b.X, a.Y * b.Y)
	end,
	__div = function(a, b)
		if type(b) == "number" then return newVector2(a.X / b, a.Y / b) end
		return newVector2(a.X / b.X, a.Y / b.Y)
	end,
	__unm = function(a) return newVector2(-a.X, -a.Y) end,
	__eq = function(a, b) return a.X == b.X and a.Y == b.Y end,
	__tostring = function(self) return string.format("%g, %g", self.X, self.Y) end,
}
local function newVector3(x, y, z)
	return setmetatable({ X = num(x), Y = num(y), Z = num(z) }, vector3Mt)
end
vector3Mt = {
	__index = function(self, key)
		if key == "__arena_type" then return "Vector3" end
		if key == "Magnitude" then
			return math.sqrt(self.X ^ 2 + self.Y ^ 2 + self.Z ^ 2)
		end
		if key == "Unit" then
			local m = math.sqrt(self.X ^ 2 + self.Y ^ 2 + self.Z ^ 2)
			return m > 0 and newVector3(self.X / m, self.Y / m, self.Z / m)
				or newVector3(0, 0, 0)
		end
		if key == "Dot" then
			return function(_, o) return self.X * o.X + self.Y * o.Y + self.Z * o.Z end
		end
		if key == "Cross" then
			return function(_, o)
				return newVector3(self.Y * o.Z - self.Z * o.Y,
					self.Z * o.X - self.X * o.Z, self.X * o.Y - self.Y * o.X)
			end
		end
		if key == "Lerp" then
			return function(_, o, a)
				a = num(a)
				return newVector3(self.X + (o.X - self.X) * a,
					self.Y + (o.Y - self.Y) * a, self.Z + (o.Z - self.Z) * a)
			end
		end
		return nil
	end,
	__add = function(a, b) return newVector3(a.X + b.X, a.Y + b.Y, a.Z + b.Z) end,
	__sub = function(a, b) return newVector3(a.X - b.X, a.Y - b.Y, a.Z - b.Z) end,
	__mul = function(a, b)
		if type(a) == "number" then return newVector3(a * b.X, a * b.Y, a * b.Z) end
		if type(b) == "number" then return newVector3(a.X * b, a.Y * b, a.Z * b) end
		return newVector3(a.X * b.X, a.Y * b.Y, a.Z * b.Z)
	end,
	__div = function(a, b)
		if type(b) == "number" then return newVector3(a.X / b, a.Y / b, a.Z / b) end
		return newVector3(a.X / b.X, a.Y / b.Y, a.Z / b.Z)
	end,
	__unm = function(a) return newVector3(-a.X, -a.Y, -a.Z) end,
	__eq = function(a, b) return a.X == b.X and a.Y == b.Y and a.Z == b.Z end,
	__tostring = function(self)
		return string.format("%g, %g, %g", self.X, self.Y, self.Z)
	end,
}

local controlPointMt = { __index = function(_, key)
	if key == "__arena_type" then return "Path2DControlPoint" end
	return nil
end }
local function newControlPoint(position, leftTangent, rightTangent)
	return setmetatable({
		Position = asUDim2(position),
		LeftTangent = asUDim2(leftTangent),
		RightTangent = asUDim2(rightTangent),
	}, controlPointMt)
end
local function copyControlPoint(point)
	if type(point) ~= "table" then return newControlPoint() end
	return newControlPoint(point.Position, point.LeftTangent, point.RightTangent)
end

-- Cubic Bezier segment between control points a and b, componentwise
-- over UDim2 scale/offset. Returns position UDim2 and derivative
-- (dx, dy) in offset space for tangent/length/bounds queries.
local function bezierSegment(a, b, t)
	local p0, p3 = a.Position, b.Position
	local p1 = p0 + a.RightTangent
	local p2 = p3 + b.LeftTangent
	local u = 1 - t
	local w0, w1, w2, w3 = u ^ 3, 3 * u ^ 2 * t, 3 * u * t ^ 2, t ^ 3
	local function mix(get)
		return w0 * get(p0) + w1 * get(p1) + w2 * get(p2) + w3 * get(p3)
	end
	local position = newUDim2(
		mix(function(p) return p.X.Scale end), mix(function(p) return p.X.Offset end),
		mix(function(p) return p.Y.Scale end), mix(function(p) return p.Y.Offset end))
	local d0, d1, d2 = 3 * u ^ 2, 6 * u * t, 3 * t ^ 2
	local dx = d0 * (p1.X.Offset - p0.X.Offset)
		+ d1 * (p2.X.Offset - p1.X.Offset) + d2 * (p3.X.Offset - p2.X.Offset)
	local dy = d0 * (p1.Y.Offset - p0.Y.Offset)
		+ d1 * (p2.Y.Offset - p1.Y.Offset) + d2 * (p3.Y.Offset - p2.Y.Offset)
	return position, dx, dy
end

local function path2dMethods(inst)
	local function points() return rawget(inst, "__arena_points") or {} end
	local function segmentAt(t)
		local pts = points()
		if #pts == 0 then return nil, nil, 0 end
		if #pts == 1 then return pts[1], pts[1], 0 end
		t = math.max(0, math.min(1, num(t)))
		local scaled = t * (#pts - 1)
		local index = math.min(#pts - 1, math.floor(scaled) + 1)
		return pts[index], pts[index + 1], scaled - (index - 1)
	end
	local methods = {}
	methods.SetControlPoints = function(_, list)
		event("path2d-set-control-points", type(list) == "table" and #list or 0)
		local stored = {}
		if type(list) == "table" then
			for i = 1, math.min(#list, 100) do
				stored[i] = copyControlPoint(list[i])
			end
		end
		rawset(inst, "__arena_points", stored)
	end
	methods.GetControlPoints = function()
		local out = {}
		for i, point in ipairs(points()) do out[i] = copyControlPoint(point) end
		return out
	end
	methods.GetControlPoint = function(_, index)
		local point = points()[num(index)]
		return point and copyControlPoint(point) or nil
	end
	methods.InsertControlPoint = function(_, index, point)
		local pts = points()
		index = math.max(1, math.min(#pts + 1, math.floor(num(index))))
		table.insert(pts, index, copyControlPoint(point))
		rawset(inst, "__arena_points", pts)
	end
	methods.UpdateControlPoint = function(_, index, point)
		local pts = points()
		if pts[num(index)] then pts[num(index)] = copyControlPoint(point) end
		rawset(inst, "__arena_points", pts)
	end
	methods.RemoveControlPoint = function(_, index)
		local pts = points()
		if pts[num(index)] then table.remove(pts, num(index)) end
		rawset(inst, "__arena_points", pts)
	end
	methods.GetSegmentCount = function() return math.max(0, #points() - 1) end
	methods.GetMaxControlPoints = function() return 100 end
	methods.GetPositionOnCurve = function(_, t)
		local a, b, local_t = segmentAt(t)
		if not a then return newUDim2(0, 0, 0, 0) end
		local position = bezierSegment(a, b, local_t)
		event("path2d-position", string.format("t=%g x=%g y=%g",
			num(t), position.X.Offset, position.Y.Offset))
		return position
	end
	methods.GetTangentOnCurve = function(_, t)
		local a, b, local_t = segmentAt(t)
		if not a then return newVector2(0, 0) end
		local _, dx, dy = bezierSegment(a, b, local_t)
		return newVector2(dx, dy)
	end
	methods.GetLength = function()
		local pts = points()
		local total = 0
		for i = 1, #pts - 1 do
			local prev = bezierSegment(pts[i], pts[i + 1], 0)
			for step = 1, 128 do
				local pos = bezierSegment(pts[i], pts[i + 1], step / 128)
				total += math.sqrt((pos.X.Offset - prev.X.Offset) ^ 2
					+ (pos.Y.Offset - prev.Y.Offset) ^ 2)
				prev = pos
			end
		end
		event("path2d-length", string.format("%g", total))
		return total
	end
	methods.GetBoundingRect = function()
		local pts = points()
		local minX, minY, maxX, maxY = math.huge, math.huge, -math.huge, -math.huge
		for i = 1, math.max(1, #pts - 1) do
			local a, b = pts[i], pts[i + 1] or pts[i]
			if a then
				for step = 0, 128 do
					local pos = bezierSegment(a, b, step / 128)
					minX = math.min(minX, pos.X.Offset)
					maxX = math.max(maxX, pos.X.Offset)
					minY = math.min(minY, pos.Y.Offset)
					maxY = math.max(maxY, pos.Y.Offset)
				end
			end
		end
		if minX == math.huge then minX, minY, maxX, maxY = 0, 0, 0, 0 end
		return setmetatable({
			Min = newVector2(minX, minY), Max = newVector2(maxX, maxY),
			Width = maxX - minX, Height = maxY - minY,
		}, { __index = function(_, key)
			if key == "__arena_type" then return "Rect" end
			return nil
		end })
	end
	methods.GetPositionOnCurveArcLength = function(_, t)
		-- Arc-length parameterisation by dense sampling of the same
		-- Bezier model; exact enough for guard arithmetic, labelled
		-- approximate by construction.
		local pts = points()
		if #pts < 2 then return methods.GetPositionOnCurve(nil, t) end
		local samples, total = {}, 0
		local prev = bezierSegment(pts[1], pts[2], 0)
		samples[1] = { distance = 0, position = prev }
		for i = 1, #pts - 1 do
			for step = 1, 128 do
				local pos = bezierSegment(pts[i], pts[i + 1], step / 128)
				total += math.sqrt((pos.X.Offset - prev.X.Offset) ^ 2
					+ (pos.Y.Offset - prev.Y.Offset) ^ 2)
				samples[#samples + 1] = { distance = total, position = pos }
				prev = pos
			end
		end
		local target = math.max(0, math.min(1, num(t))) * total
		for _, sample in ipairs(samples) do
			if sample.distance >= target then return sample.position end
		end
		return samples[#samples].position
	end
	return methods
end

-- Instance.new: Path2D gets the real control-point model above so
-- guards that read back what they set get their own values, not a
-- proxy; other classes stay recording proxies.
local instances = {}
local function newInstance(className, parent)
	event("instance-new", className)
	local inst = proxy("Instance:" .. tostring(className))
	rawset(inst, "ClassName", className)
	rawset(inst, "Name", className)
	if parent ~= nil then rawset(inst, "Parent", parent) end
	if className == "Path2D" then
		rawset(inst, "__arena_points", {})
		for name, fn in pairs(path2dMethods(inst)) do rawset(inst, name, fn) end
	end
	instances[#instances + 1] = inst
	return inst
end

-- Environment lookups are recorded once per name: a VM resolving the
-- same global in a hot loop must not spend the whole event budget on
-- repeats and evict the names that identify its surface.
local envGetSeen, envSetSeen = {}, {}
local function noteEnvGet(key)
	local name = tostring(key)
	if envGetSeen[name] then return end
	envGetSeen[name] = true
	event("env-get", name)
end
local function noteEnvSet(key)
	local name = tostring(key)
	if envSetSeen[name] then return end
	envSetSeen[name] = true
	event("env-set", name)
end

local envProxy
envProxy = setmetatable({}, {
	__index = function(_, key)
		noteEnvGet(key)
		return rawget(env, key)
	end,
	__newindex = function(_, key, value)
		noteEnvSet(key)
		rawset(env, key, value)
	end,
})

-- Scheduler: task.defer/spawn/delay queue drained cooperatively so a
-- VM that yields to its deferred resume keeps running. The client
-- accepts a thread as well as a function for all three and returns
-- the thread; a pack that hands over a coroutine (a common VM entry
-- shape) must be resumed, not called -- calling a thread value was
-- a recorder error that silently dropped the payload thread.
local queue = {}
local cancelledThreads = {}
local function enqueue(fn, ...)
	local args = { ... }
	local thread
	if type(fn) == "thread" then
		thread = fn
	elseif type(fn) == "function" then
		thread = coroutine.create(fn)
	else
		event("task-invalid", type(fn))
		return nil
	end
	local function resumeThread()
		if cancelledThreads[thread] then return end
		if coroutine.status(thread) == "dead" then return end
		local ok, err = coroutine.resume(thread, table.unpack(args))
		args = {}
		if not ok then error(err, 0) end
		if coroutine.status(thread) == "suspended"
			and not cancelledThreads[thread] then
			-- Bare yield: park until the next drain round resumes it,
			-- bounded by the drain/resume caps in the runner below.
			queue[#queue + 1] = resumeThread
		end
	end
	queue[#queue + 1] = resumeThread
	return thread
end

local function copyWith(original, overrides)
	local copy = {}
	for key, value in pairs(original) do copy[key] = value end
	for key, value in pairs(overrides) do copy[key] = value end
	return copy
end

local function wrapLoaded(fn, chunkName)
	if type(fn) ~= "function" then return fn end
	return function(...)
		for i = 1, select("#", ...) do
			local value = select(i, ...)
			if type(value) == "string" and #value >= 1024 then
				event("blob-arg", "chunk=" .. tostring(chunkName or "") .. " arg=" .. i .. " bytes=" .. #value)
				artifact("blob", value)
			elseif type(value) == "buffer" and buffer.len(value) >= 1024 then
				local data = buffer.tostring(value)
				event("blob-arg", "chunk=" .. tostring(chunkName or "") .. " arg=" .. i .. " bytes=" .. #data)
				artifact("blob", data)
			end
		end
		local results = { fn(...) }
		for i, value in ipairs(results) do
			if type(value) == "function" then results[i] = wrapLoaded(value, chunkName) end
		end
		return table.unpack(results)
	end
end

local function spyLoad(kind)
	return function(source, chunkName, ...)
		if type(source) == "string" then
			event(kind, "chunk=" .. tostring(chunkName or "") .. " bytes=" .. #source)
			if #source >= 256 then artifact("chunk", source) end
			constant(kind .. "-source", string.sub(source, 1, 4096))
		else
			event(kind, "non-string source type=" .. type(source))
		end
		local fn, err = compile(source, chunkName)
		if not fn then return nil, err end
		pcall(setfenv, fn, env)
		return wrapLoaded(fn, chunkName)
	end
end

-- Install boundary spies into the globals the pack resolves.
env.loadstring = spyLoad("loadstring")
env.load = spyLoad("load")
env.print = function(...)
	printCalls += 1
	if printCalls > 3000 then
		printSuppressed += 1
		return
	end
	local parts = {}
	for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
	prints[#prints + 1] = table.concat(parts, "\t")
end
env.warn = env.print
local errorCounts = {}
env.error = function(message, level)
	local key = tostring(message)
	errorCounts[key] = (errorCounts[key] or 0) + 1
	if errorCounts[key] <= 3 then event("error", string.sub(key, 1, 120)) end
	return realError(message, level)
end
local realFormat = string.format
env.string = copyWith(string, {
	char = function(...)
		local value = realChar(...)
		if select("#", ...) >= 2 then constant("string.char", value) end
		return value
	end,
	format = function(fmt, ...)
		local value = realFormat(fmt, ...)
		-- Only %s assembly is a name crossing the boundary; numeric
		-- formats (%02x and friends) are decoder inner loops whose
		-- fragments flood the constant cap with hex noise.
		if type(fmt) == "string" and string.find(fmt, "%%s") then
			constant("string.format", value)
		end
		return value
	end,
})
env.table = copyWith(table, {
	concat = function(t, sep, i, j)
		local ok, value = pcall(realConcat, t, sep, i, j)
		if not ok then
			-- A pack assembling a string from probe results holds
			-- recorder proxies/value tables where the client would
			-- have given it strings or numbers; the strict concat
			-- error would end the capture at the recorder's fidelity
			-- gap. Coerce elementwise (labelled in events) so the
			-- assembly crosses the boundary and is captured.
			if type(t) ~= "table" then error(value, 2) end
			local parts, coerced = {}, 0
			local first, last = i or 1, j or #t
			for index = first, last do
				local element = t[index]
				if type(element) == "string" or type(element) == "number" then
					parts[#parts + 1] = element
				elseif element == nil then
					parts[#parts + 1] = ""
					coerced += 1
				else
					parts[#parts + 1] = tostring(element)
					coerced += 1
				end
			end
			event("concat-coerced", coerced .. " element(s)")
			value = realConcat(parts, type(sep) == "string" and sep or "")
		end
		constant("table.concat", value)
		return value
	end,
})
if type(buffer) == "table" then
	local realBuffer = buffer
	env.buffer = copyWith(realBuffer, {
		fromstring = function(value)
			if type(value) == "string" and #value >= 1024 then
				event("buffer-fromstring", "bytes=" .. #value)
				artifact("blob", value)
			end
			return realBuffer.fromstring(value)
		end,
		tostring = function(value)
			local data = realBuffer.tostring(value)
			if #data >= 1024 then
				event("buffer-tostring", "bytes=" .. #data)
				artifact("blob", data)
			end
			return data
		end,
		readstring = function(value, offset, count)
			local data = realBuffer.readstring(value, offset, count)
			constant("buffer.readstring", data)
			return data
		end,
	})
end
env.task = {
	wait = function() return 0, 0 end,
	defer = function(fn, ...) return enqueue(fn, ...) end,
	spawn = function(fn, ...) return enqueue(fn, ...) end,
	delay = function(_, fn, ...) return enqueue(fn, ...) end,
	cancel = function(thread)
		if type(thread) == "thread" then cancelledThreads[thread] = true end
	end,
	synchronize = function() end,
	desynchronize = function() end,
}
env.getfenv = function(level)
	if level == nil or level == 0 or level == 1 then return envProxy end
	return envProxy
end
env.getgenv = function() return envProxy end
env.getrenv = function() return envProxy end
env.game = proxy("game")
env.workspace = proxy("workspace")
env.Instance = { new = newInstance, fromExisting = function(inst) return inst end }
-- Enum items with Name/EnumType identity: Enum.X.Y == Enum.X.Y and
-- .Name is the item name string, like the client. Value is 0: the
-- real numeric value is not modelled and is not faked.
local enumTypes = {}
env.Enum = setmetatable({}, { __index = function(_, typeName)
	event("enum-get", typeName)
	if not enumTypes[typeName] then
		local items = {}
		enumTypes[typeName] = setmetatable({}, { __index = function(_, itemName)
			if itemName == "GetEnumItems" then
				return function() return {} end
			end
			if not items[itemName] then
				items[itemName] = setmetatable({
					Name = itemName, Value = 0, EnumType = typeName,
				}, {
					__index = function(_, key)
						if key == "__arena_type" then return "EnumItem" end
						return nil
					end,
					__tostring = function()
						return "Enum." .. tostring(typeName) .. "." .. tostring(itemName)
					end,
				})
			end
			return items[itemName]
		end })
	end
	return enumTypes[typeName]
end })
env.typeof = function(value)
	if type(value) == "table" then
		if rawget(value, "__arena_name") then return "Instance" end
		local tag = value.__arena_type
		if type(tag) == "string" then return tag end
	end
	return type(value)
end
env.UDim2 = {
	new = function(a, b, c, d) return newUDim2(a, b, c, d) end,
	fromOffset = function(x, y) return newUDim2(0, x, 0, y) end,
	fromScale = function(x, y) return newUDim2(x, 0, y, 0) end,
}
env.UDim = {
	new = function(a, b) return newUDim(a, b) end,
	fromOffset = function(x) return newUDim(0, x) end,
	fromScale = function(x) return newUDim(x, 0) end,
}
env.Vector3 = {
	new = function(x, y, z) return newVector3(x, y, z) end,
	zero = newVector3(0, 0, 0), one = newVector3(1, 1, 1),
	xAxis = newVector3(1, 0, 0), yAxis = newVector3(0, 1, 0),
	zAxis = newVector3(0, 0, 1),
}
env.Vector2 = {
	new = function(x, y) return newVector2(x, y) end,
	zero = newVector2(0, 0), one = newVector2(1, 1),
	xAxis = newVector2(1, 0), yAxis = newVector2(0, 1),
}
env.CFrame = { new = function() return proxy("CFrame") end,
	Angles = function() return proxy("CFrame") end,
	fromEulerAnglesXYZ = function() return proxy("CFrame") end }
env.Color3 = {
	new = function(r, g, b)
		return setmetatable({ R = num(r), G = num(g), B = num(b) },
			{ __index = function(_, key)
				if key == "__arena_type" then return "Color3" end
				return nil
			end })
	end,
	fromRGB = function(r, g, b)
		return env.Color3.new(num(r) / 255, num(g) / 255, num(b) / 255)
	end,
}
env.Random = { new = function()
	return { NextNumber = function() return 0.5 end, NextInteger = function(_, lo) return lo or 0 end }
end }
env.Path2DControlPoint = { new = function(a, b, c)
	return newControlPoint(a, b, c)
end }
env.tick = function() return 0 end
env.time = function() return 0 end
env.identifyexecutor = function() return "Delta", "1.0.0" end
env.getexecutorname = function() return "Delta" end

-- Direct global boundary: reads of globals the recorder does not
-- provide (executor API probes are the usual case) and writes of new
-- globals are named once each. Present globals resolve raw, exactly
-- as before; a missing global still reads nil, honestly.
setmetatable(env, {
	__index = function(_, key)
		noteEnvGet(key)
		return nil
	end,
	__newindex = function(_, key, value)
		noteEnvSet(key)
		rawset(env, key, value)
	end,
})

-- Run the target on a coroutine and drain the task queue; a bare
-- yield parks until a deferred resume is queued, like the client.
local status = "completed"
local runError = ""
pcall(setfenv, target, env)
local main = coroutine.create(function() return target() end)
local resumes = 0
while coroutine.status(main) ~= "dead" and resumes < 4096 do
	resumes += 1
	local ok, err = coroutine.resume(main)
	if not ok then
		status = "runtime_error"
		runError = tostring(err)
		event("runtime-error", string.sub(runError, 1, 200))
		break
	end
	if coroutine.status(main) == "dead" then break end
	if #queue == 0 then
		status = "yielded"
		event("yielded", "no deferred resume queued")
		break
	end
	local batch = queue
	queue = {}
	for _, job in ipairs(batch) do
		local jobOk, jobErr = pcall(job)
		if not jobOk then event("task-error", string.sub(tostring(jobErr), 1, 200)) end
	end
end
-- Drain anything queued by the final resume.
local drainRounds = 0
while #queue > 0 and drainRounds < 64 do
	drainRounds += 1
	local batch = queue
	queue = {}
	for _, job in ipairs(batch) do
		local jobOk, jobErr = pcall(job)
		if not jobOk then event("task-error", string.sub(tostring(jobErr), 1, 200)) end
	end
end

local lines = {
	"-- Arena Env pack recorder (Luau): boundary capture in an isolated sandbox; labelled partial, not original source.",
}
for _, e in ipairs(events) do lines[#lines + 1] = "-- [pack] " .. e end
for _, line in ipairs(prints) do
	lines[#lines + 1] = string.format("print(%q) -- observed", line)
end
if #constants > 0 then
	lines[#lines + 1] = string.format("-- [pack] %d assembled constant string(s) captured at the environment boundary:", #constants)
	for i = 1, math.min(#constants, 64) do
		lines[#lines + 1] = string.format("-- [pack] constant %q", string.sub(constants[i], 1, 160))
	end
end
if constantsSuppressed > 0 then
	local reasons = {}
	for reason, count in pairs(suppressedByReason) do
		reasons[#reasons + 1] = reason .. "=" .. count
	end
	table.sort(reasons)
	lines[#lines + 1] = string.format(
		"-- [pack] %d unique constant(s) suppressed (%s); binary captures are still-encoded or packed values, not names",
		constantsSuppressed, table.concat(reasons, ", "))
end
for _, item in ipairs(artifacts) do
	lines[#lines + 1] = string.format("-- [pack] captured %s artifact: %d bytes (attached separately, labelled capture)", item.kind, #item.data)
end
lines[#lines + 1] = "-- [pack] status: " .. status

local function jsonEscape(value)
	return (string.gsub(tostring(value), '[%z\1-\31\\"]', function(ch)
		if ch == '"' then return '\\"' end
		if ch == "\\" then return "\\\\" end
		return string.format("\\u%04x", string.byte(ch))
	end))
end
local function jsonArray(values)
	local parts = {}
	for i, value in ipairs(values) do parts[i] = '"' .. jsonEscape(value) .. '"' end
	return "[" .. table.concat(parts, ",") .. "]"
end
local envGets, envSets, errorCodes = {}, {}, {}
for _, e in ipairs(events) do
	local name = string.match(e, "^env%-get (.+)$")
	if name then envGets[#envGets + 1] = name end
	local setName = string.match(e, "^env%-set (.+)$")
	if setName then envSets[#envSets + 1] = setName end
	local code = string.match(e, "^error (.+)$")
	if code then errorCodes[#errorCodes + 1] = code end
end
local artifactMeta = {}
for i, item in ipairs(artifacts) do
	artifactMeta[i] = string.format('{"kind":"%s","bytes":%d}', item.kind, #item.data)
end
local function jsonCountMap(map)
	local parts = {}
	for key, value in pairs(map) do
		parts[#parts + 1] = string.format('"%s":%d', jsonEscape(key), value)
	end
	table.sort(parts)
	return "{" .. table.concat(parts, ",") .. "}"
end
local binaryMeta = {}
for i, item in ipairs(binaryConstants) do
	binaryMeta[i] = string.format('{"kind":"%s","bytes":%d,"printable":%g}',
		jsonEscape(item.kind), item.bytes, item.printable)
end
local diagnostics = string.format(
	'{"status":"%s","error":"%s","packRecorder":true,"constants":%s,"constantsSuppressed":%d,'
		.. '"constantsSuppressedByKind":%s,"constantsSuppressedByReason":%s,"binaryConstants":[%s],'
		.. '"prints":%s,"envGets":%s,"envSets":%s,"errorCodes":%s,"artifacts":[%s],"printCalls":%d,"printSuppressed":%d,'
		.. '"dynamicSourceCaptures":%d,"captures":%d,"partial":true}',
	status, jsonEscape(string.sub(runError, 1, 500)), jsonArray(constants), constantsSuppressed,
	jsonCountMap(suppressedByKind), jsonCountMap(suppressedByReason),
	table.concat(binaryMeta, ","),
	jsonArray(prints), jsonArray(envGets), jsonArray(envSets), jsonArray(errorCodes),
	table.concat(artifactMeta, ","), printCalls, printSuppressed,
	#artifacts, #artifacts)
-- Artifacts ride in the trace slot as length-prefixed records the host
-- splits back out; the rendered output above only names their sizes.
local traceParts = {}
for _, item in ipairs(artifacts) do
	traceParts[#traceParts + 1] = item.kind .. "\n" .. #item.data .. "\n" .. item.data
end
return table.concat(lines, "\n"), #lines, "", "", table.concat(traceParts, "\n@@PACK-ARTIFACT@@\n"), diagnostics
