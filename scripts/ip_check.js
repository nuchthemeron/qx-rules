// 节点 IP 信息展示（QX geo_location_checker 脚本）
// 用法：geo_location_checker = http://ipwho.is, <本脚本地址>
// 注意：ipwho.is 要用 http，实测 https 在 QX 里拿不到结果（2026-11）
// 兼容 ipwho.is / ip-api / ipinfo 的返回格式

// 出错时只调用一次 $done(null) 并跳过后面的处理（用 if/else，不用函数包装）
var obj = null;
if ($response.statusCode == 200 && $response.body) {
  try {
    obj = JSON.parse($response.body);
  } catch (e) {
    obj = null;
  }
}

if (!obj || obj.success === false || obj.status === "fail" || obj.bogon === true) {
  $done(null);
} else {

// ==========================================
// 1. 国旗 Emoji (ISO 3166-1)
// ==========================================
var getFlag = function (cc) {
  if (!cc || typeof cc !== "string") return "🌐";
  var code = cc.trim().toUpperCase();
  if (code === "TW") code = "CN";
  if (code === "UK") code = "GB";
  if (code.length !== 2) return "🌐";
  return code.replace(/./g, function (c) {
    return String.fromCodePoint(c.charCodeAt(0) + 127397);
  });
};

var cc =
  obj.country_code ||
  obj.countryCode ||
  (obj.country && obj.country.length === 2 ? obj.country : "") ||
  "UN";
var flag = getFlag(cc);

// ==========================================
// 2. 标准英文城市名
// ==========================================
var countryName = String(obj.country_name || obj.country || "").trim();
var city = String(
  obj.city ||
  obj.region ||
  obj.regionName ||
  countryName ||
  cc
).trim();

if (
  !/^(New York|Mexico|Kansas|Salt Lake|Oklahoma|Panama|Vatican|Ho Chi Minh|Quezon|Cebu|Davao)\s+City$/i.test(
    city
  )
) {
  city = city.replace(/\s+City$/i, "");
}

// ==========================================
// 3. 提取真实 ASN
// ==========================================
var conn = obj.connection || {};
var asnObj = obj.asn && typeof obj.asn === "object" ? obj.asn : null;
var asn = "";

if (asnObj && asnObj.asn) {
  asn = "AS" + String(asnObj.asn).replace(/^AS/i, "");
} else if (obj.asn && (typeof obj.asn === "number" || typeof obj.asn === "string")) {
  asn = "AS" + String(obj.asn).replace(/^AS/i, "");
} else if (conn.asn) {
  asn = "AS" + String(conn.asn).replace(/^AS/i, "");
} else if (obj.as) {
  var m = String(obj.as).match(/^(AS\d+)/i);
  if (m) asn = m[1].toUpperCase();
} else if (obj.org && /^AS\d+/i.test(obj.org)) {
  var m2 = String(obj.org).match(/^(AS\d+)/i);
  if (m2) asn = m2[1].toUpperCase();
}

// ==========================================
// 4. 公司名提取与 Apple 风格排版 (Title Case)
// ==========================================
var isInvalidProvider = function (str) {
  if (!str || typeof str !== "string") return true;
  var s = str.replace(/^AS\d+\s*[-–—:]?\s*/i, "").trim();
  if (!s) return true;
  return /^(private\s*customer|unknown|unassigned|whois|privacy|redacted|none|n\/a|-+)$/i.test(
    s
  );
};

var candidates = [
  asnObj ? asnObj.name : "",
  obj.organization,
  conn.org,
  obj.org,
  obj.isp,
  conn.isp,
  obj.as_organization,
  obj.as
];

var rawProvider = "";
for (var i = 0; i < candidates.length; i++) {
  if (!isInvalidProvider(candidates[i])) {
    rawProvider = String(candidates[i])
      .replace(/^AS\d+\s*[-–—:]?\s*/i, "")
      .trim();
    break;
  }
}

// 大小写美化：长单词转首字母大写 (Sakura, Oracle)，短缩写保留全大写 (AWS, DMIT, IIJ)
var toAppleStyleCase = function (str) {
  return str.replace(/\b([A-Za-z0-9]+)\b/g, function (word) {
    if (/^(AWS|GCP|OCI|IBM|NTT|KDDI|IIJ|BBIX|DMIT|BGP|CDN|VPS|HKT|HKBN|PCCW|CMI|CTG|CN2|OVH|GSL|EGI)$/i.test(word)) {
      return word.toUpperCase();
    }
    if (/^cloudflare$/i.test(word)) return "Cloudflare";
    if (/^digitalocean$/i.test(word)) return "DigitalOcean";
    if (word.length <= 3 && !/^(the|and|for|net|org|com|isp|inc|ltd)$/i.test(word)) {
      return word.toUpperCase();
    }
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  });
};

var cleanCompanyName = function (raw, cityStr, countryStr, ccStr) {
  if (!raw) return "Network";
  var s = raw.trim();

  s = s.replace(/\s*[\(\[\{]([^\)\]\}]*)[\)\]\}]\s*$/, function (full, inner) {
    if (/\d/.test(inner)) return full;
    if (/^[A-Za-z\s,.]{2,20}$/.test(inner.trim())) return "";
    return full;
  });

  s = s.replace(/\s*[-–—|]\s*([A-Za-z\s,.]+)$/, function (full, tail) {
    var t = tail.trim().toLowerCase();
    if (
      t === cityStr.toLowerCase() ||
      t === countryStr.toLowerCase() ||
      t === ccStr.toLowerCase() ||
      /^(hong\s*kong|singapore|tokyo|osaka|japan|usa|united\s*states|uk|germany|frankfurt|korea|seoul|taiwan|asia|apac|global|international|apnic|arin|ripe|lacnic|branch|datacenter|limited|ltd\.?|inc\.?|llc|corp\.?)$/i.test(
        t
      )
    ) {
      return "";
    }
    return full;
  });

  var cleaned = s
    .replace(
      /,?\s*\b(Communications?|Telecommunications?|Telecom|Broadband|Networks?|Holdings?|Technologies|Technology|Tech|Systems?|Solutions?|Services?|International|Global|Group|Enterprise|Enterprises|Data\s*Center|Datacenter|Hosting|Server|Servers|Computing|Information|Digital|Media|Internet|Infrastructure)\b\.?/gi,
      ""
    )
    .replace(
      /,?\s*\b(Limited|Ltd\.?|Inc\.?|Incorporated|Corp\.?|Corporation|L\.?L\.?C\.?|Co\.?|Company|GmbH|S\.?A\.?|S\.?R\.?L\.?|Pte\.?|B\.?V\.?|N\.?V\.?|PLC|LLP|AG|KG|OY|AB)\b\.?/gi,
      ""
    )
    .replace(/\s+/g, " ")
    .replace(/^[,.\s\-–—|/]+|[,.\s\-–—|/]+$/g, "")
    .trim();

  if (!cleaned || cleaned.length < 2) {
    var words = s.split(/[\s,.\-–—|/]+/).filter(Boolean);
    cleaned = words.length > 0 ? words[0] : s;
  }

  return toAppleStyleCase(cleaned);
};

var company = cleanCompanyName(rawProvider, city, countryName, cc);

// ==========================================
// 5. 优雅降级兜底：接口没给 ASN 时按公司名推测（大厂常有多个 ASN，推测值不一定准，详情里会标注）
// ==========================================
var asnGuessed = false;
if (!asn) {
  var rawAll = rawProvider + " " + company;
  if (/\bGOOGLE\s*CLOUD\b/i.test(rawAll)) asn = "AS396982";
  else if (/\bGOOGLE\b/i.test(company)) asn = "AS15169";
  else if (/\bORACLE\b/i.test(company)) asn = "AS31898";
  else if (/\bCLOUDFLARE\b/i.test(company)) asn = "AS13335";
  else if (/\b(AMAZON|AWS)\b/i.test(company)) asn = "AS16509";
  else if (/\b(MICROSOFT|AZURE)\b/i.test(company)) asn = "AS8075";
  else if (/\bDIGITALOCEAN\b/i.test(company)) asn = "AS14061";
  else if (/\b(VULTR|CHOOPA)\b/i.test(company)) asn = "AS20473";
  else if (/\b(LINODE|AKAMAI)\b/i.test(company)) asn = "AS63949";
  else if (/\bDMIT\b/i.test(company)) asn = "AS54574";
  if (asn) asnGuessed = true;
}

// ==========================================
// 6. 极简无符号空格输出：品牌在前 + AS号在后
// ==========================================
var title = flag + " " + city;
var subtitle = company + (asn ? " " + asn : "");

var ip = obj.ip || obj.query || "0.0.0.0";
var tz =
  obj.timezone && typeof obj.timezone === "object"
    ? obj.timezone.id
    : obj.timezone || "UTC";

var nodeTag = (typeof $environment !== "undefined" && $environment.params) ? String($environment.params).trim() : "";

var descLines = [];
if (nodeTag) descLines.push("Node: " + nodeTag);
descLines.push(
  "IP: " + ip,
  "Location: " + city + ", " + (countryName || cc),
  "Network: " + subtitle + (asnGuessed ? " (ASN guessed by name)" : ""),
  "Raw Org: " + (rawProvider || "N/A"),
  "Timezone: " + tz
);

$done({
  title: title,
  subtitle: subtitle,
  ip: ip,
  description: descLines.join("\n")
});

}
