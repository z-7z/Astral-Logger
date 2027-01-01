# Roblox API data (compact, lazy-parseable)

بيانات Roblox API كاملة بصيغة نصية مدمجة، جاهزة للدمج في Luau runtime
والقراءة الكسولة (parse عند الحاجة فقط، بدون فك كل شيء عند الإقلاع).
لم يُعدَّل الـruntime نفسه؛ هذه الملفات بيانات + سكربت توليد فقط.

## المصدر والأعداد

- المصدر: `https://raw.githubusercontent.com/MaximumADHD/Roblox-Client-Tracker/roblox/API-Dump.json`
  (مرآة علنية معروفة لـRoblox client API dump)، الحجم الأصلي 7894.4 KB.
- بصمة النسخة المولّدة منها: انظر `meta.txt` (`dump_sha256`).
- الأعداد: 978 كلاس، 3947 خاصية، 3646 دالة، 21 callback، 877 حدث،
  682 enum بـ3877 عضوًا، 772 نوعًا مميزًا في قاموس الأنواع.

| الملف | الحجم | المحتوى |
|---|---|---|
| `classes.txt` | 19.4 KB | كلاس، superclass، وسوم الكلاس |
| `properties.txt` | 79.2 KB | خصائص مقسمة لأقسام لكل كلاس |
| `functions.txt` | 142.1 KB | دوال + callbacks (`~` قبل الاسم) |
| `events.txt` | 36.7 KB | أحداث |
| `enums.txt` | 54.7 KB | enums بأعضائها وقيمها |
| `types.txt` | 17.0 KB | قاموس الأنواع (كود base36 = رقم السطر) |
| `meta.txt` | 0.6 KB | المصدر، البصمة، الأعداد، القواميس |
| **المجموع** | **349.7 KB** | مقابل 7894.4 KB للـJSON الأصلي (~22x أصغر) |

## الصيغة العامة

- سطر لكل سجل، الحقول مفصولة بـ`|`، والحقول الفارغة في النهاية محذوفة
  (حقل فارغ في الوسط = قيمة افتراضية/لا شيء).
- الأعداد (أكواد الأنواع، فهارس الكلاسات، بتات الوسوم) بـbase36
  (`0-9a-z`)، تُفك في Luau بـ`tonumber(s, 36)`.
- لا ملف يحتوي `]]`، فكل ملف آمن للتضمين كما هو داخل Luau long string
  `[[ ... ]]` (السطر الجديد الأول بعد `[[` يتجاهله Luau تلقائيًا).
- أسماء الأعضاء قد تحتوي مسافات وعلامات اقتباس (مثل خصائص Studio)،
  لكنها لا تحتوي أبدًا `|` أو `;` أو سطرًا جديدًا — يتحقق السكربت من ذلك
  ويفشل بصوت عالٍ لو تغيّر هذا في dump مستقبلي.

### `types.txt`
سطر لكل نوع: `Category:Name` (مثل `Primitive:bool`، `Enum:EasingStyle`،
`Class:Part`، `DataType:Vector3`، `Group:Array`). رقم السطر (يبدأ من 0)
هو كود النوع بـbase36 في بقية الملفات. الترتيب بالأكثر استخدامًا أولًا
حتى تأخذ الأنواع الشائعة أكوادًا من حرف واحد. **ترتيب القاموس يتغير بين
نسخ الـdump، فأعد توليد كل الملفات معًا ولا تخلط نسخًا.**

### `classes.txt`
`Name|SuperIndex|TagBits` — ترتيب الأسطر هو فهرس الكلاس (يبدأ من 0)،
و`SuperIndex` فهرس الـsuperclass بـbase36 (فارغ لـ`Object` الجذر).
بتات وسوم الكلاس بالترتيب: `NotCreatable, Service, Deprecated,
NotBrowsable, NotReplicated, PlayerReplicated` (البت 0 = الأول).
ملحوظة: لا يوجد وسم `Hidden` للكلاسات في الـdump؛ الأقرب هو
`NotBrowsable`. وسم `Hidden` موجود للأعضاء.

### `properties.txt` / `functions.txt` / `events.txt`
أقسام لكل كلاس: سطر `@ClassName` ثم سطر لكل عضو **معرّف في هذا الكلاس
نفسه** (الأعضاء الموروثة لا تتكرر؛ امشِ سلسلة الـsuperclass من
`classes.txt` للوصول إليها).

- خاصية: `Name|TypeCode|TagBits|SecurityRW`
  (`SecurityRW` حرفان: قراءة ثم كتابة؛ محذوف إن كان `None/None`).
- دالة: `Name|ReturnCodes|Params|TagBits|Security`
  (`ReturnCodes` أكواد مفصولة بـ`,` للقيم المتعددة؛ callback يبدأ بـ`~`).
- حدث: `Name|Params|TagBits|Security`.
- `Params`: `name:TypeCode` مفصولة بـ`;`، وعلامة `?` بعد اسم الباراميتر
  تعني أن له قيمة افتراضية (القيمة نفسها غير محفوظة — تبسيط مقصود).
- بتات وسوم العضو بالترتيب: `ReadOnly, Hidden, NotScriptable, Deprecated,
  NotReplicated, NotBrowsable, Yields, NoYield, CanYield, CustomLuaState`.
- أكواد الأمان: `-`=None، `R`=RobloxScriptSecurity، `P`=PluginSecurity،
  `S`=RobloxSecurity، `L`=LocalUserSecurity، `X`=NotAccessibleSecurity
  (محذوف إن كان `-` أو `--`).

### `enums.txt`
`Name|TagBits|Item,Item,...` — العضو بلا قيمة يعني قيمته = قيمة السابق
+1 (الأول = 0)، وإلا `Item=Value`. بتات الوسوم: `Deprecated` فقط حاليًا.

### ما حُذف عمدًا (غير لازم للـLogger)
`Category`، `Serialization`، `ThreadSafety`، `Capabilities`،
`MemoryCategory`، `SimulationAccess`، وقيم الباراميترات الافتراضية
(يبقى مؤشر `?` فقط). كل ما عدا ذلك محفوظ ويتحقق منه السكربت برحلة
ذهاب-وإياب كاملة ضد الـdump.

## قراءة كسولة في Luau (مثال)

```lua
-- DATA.properties / DATA.classes / ... هي نصوص الملفات مضمّنة بـ[[ ]]
local function section(data: string, className: string): { string }
    local hay = "\n" .. data
    local head = "\n@" .. className .. "\n"
    local s = string.find(hay, head, 1, true)
    if not s then return {} end
    local bodyStart = s + #head
    local e = string.find(hay, "\n@", bodyStart, true)
    local body = string.sub(hay, bodyStart, e and (e - 1) or -2) -- -2: drop trailing \n
    return string.split(body, "\n")
end

-- خاصية معرّفة في الكلاس نفسه:
for _, line in section(DATA.properties, "AccessoryDescription") do
    local f = string.split(line, "|") -- f[1]=Name, f[2]=TypeCode, f[3]=TagBits?, f[4]=Security?
    if f[1] == "Order" then print(f[2]) end -- كود نوع Primitive:int في types.txt
end

-- وسم عضو: ReadOnly هو البت 0
local function hasTag(tagBitsField: string?, bit: number): boolean
    if not tagBitsField or tagBitsField == "" then return false end
    return bit32.band(tonumber(tagBitsField, 36), bit32.lshift(1, bit)) ~= 0
end
```

للوصول لعضو موروث (مثل `Part.Mass` المعرّفة في `BasePart`): ابنِ خريطة
`name -> {superName, tagBits}` من `classes.txt` مرة واحدة (978 سطرًا)،
ثم امشِ السلسلة وجرّب `section()` في كل مستوى. فك قاموس `types.txt`
مرة واحدة عند أول حاجة (772 سطرًا) أو ابحث عن سطر الكود عند الطلب.
لـenum واحد: ابحث عن `"\nEasingStyle|"` في `enums.txt` وافصل الحقل
الثالث بـ`,` ثم طبّق قاعدة القيمة التسلسلية.

## إعادة التوليد

```sh
python3 generate.py                    # تنزيل أحدث dump وإعادة التوليد + التحقق
python3 generate.py --input dump.json  # من نسخة محلية
```

السكربت يكتب الملفات السبعة، يطبع الأحجام بالكيلوبايت والأعداد، ثم
يتحقق: فك ترميز الملفات ومقارنتها كاملة بالـdump (0 اختلاف) + أمثلة
محددة. يفشل بصوت عالٍ عند وسم/مستوى أمان/فاصل غير معروف حتى يُمدَّد
القاموس بوعي (إضافة في النهاية فقط حتى تبقى البتات الحالية ثابتة).

## تحقق الأمثلة (على النسخة الحالية)

- `AccessoryDescription.Order` → خاصية `Primitive:int`، بلا وسوم، أمان None/None. ✓
- `Part.Mass` → موروثة من `BasePart`، `Primitive:float`، وسما
  `ReadOnly` + `NotReplicated`. ✓
- `Instance.Sandboxed` → خاصية `Primitive:bool`، وسم `NotReplicated`. ✓
- `Enum.EasingStyle.Bezier` → 11. ✓
- `AudioAnalyzer.WiringChanged` → حدث بباراميترات
  `connected:bool, pin:string, wire:Class:Wire, instance:Class:Instance`. ✓
- `AnimationBinding` → superclass `Instance` و**بلا أي وسوم في هذا
  الـdump، أي ليست `NotCreatable`** رغم التوقع؛ البيانات تعكس الـdump
  كما هو ولم تُعدَّل يدويًا. إن كان الـruntime يعتمد على كونها
  NotCreatable فليضف استثناءً صريحًا عنده أو يتحقق من مصدر آخر. ⚠️
