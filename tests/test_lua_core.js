const { lua, lauxlib, lualib, to_luastring } = require('fengari');
const fs = require('fs');
const path = require('path');
const L = lauxlib.luaL_newstate();
lualib.luaL_openlibs(L);

function run(code) {
  if (lauxlib.luaL_dostring(L, to_luastring(code)) !== lua.LUA_OK) {
    throw new Error(lua.lua_tojsstring(L, -1));
  }
}

// Simulate client where realm name is empty string (Forever behavior during early load)
run(`
  function GetNormalizedRealmName() return "" end
  function GetRealmName() return "" end
  function UnitFactionGroup() return "Horde" end
  function GetBuildInfo() return "1.60.1", "71037", "Nov 2026", 16001 end
  function CreateFrame() return { RegisterEvent = function() end, SetScript = function() end } end
  function time() return 1795324800 end
  MarketSyncDB = {}
  MarketSync = {
    GetRealmDB = function() return { GuildData = {} } end,
    GetForeverAuctionRuleset = function() return "english" end,
    NormalizeSyncRealm = function(r) return r end,
    InvalidateIndexCache = function() end
  }
  MarketSyncDataDB = {
    ["english@Horde"] = { ["13464"] = { m = 12500, q = 10, t = 1795324800 } }
  }
`);

const coreLua = fs.readFileSync(path.join(__dirname, '../MarketSyncData/Core.lua'), 'utf8');
run(coreLua);
run(`
  MarketSyncData.flavor = "forever"
  -- Pack rows stay in the pack; nothing is copied into MarketSync's GuildData.
  local guildData = {}
  MarketSync.GetRealmDB = function() return { GuildData = guildData } end
  local ok, inserted = MarketSyncData.InjectIntoMarketSync()
  assert(ok == true and inserted == 0 and next(guildData) == nil, "The pack must not be copied into GuildData")
  -- Lookups read the pack directly, even when the realm name is empty during early load.
  local rec = MarketSyncData.GetPrice(13464)
  assert(rec and rec.m == 12500, "GetPrice should read this character's market: " .. tostring(rec and rec.m))
  assert(MarketSyncData.GetPrice(99999) == nil, "Unknown items have no pack price")
  print("Fengari Lua test passed! Pack read directly, GuildData untouched.")
`);
// Classic and Retail resolve this character's market through Index.lua and load only that pack.
{
  const L2 = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L2);
  const run2 = (code) => {
    if (lauxlib.luaL_dostring(L2, to_luastring(code)) !== lua.LUA_OK) throw new Error(lua.lua_tojsstring(L2, -1));
  };
  run2(`
    realmName = "Nazgrim"
    function GetNormalizedRealmName() return realmName end
    function GetRealmName() return realmName end
    function UnitFactionGroup() return "Horde" end
    function GetBuildInfo() return "5.5.3", "1", "Dec 2026", 50503 end
    loaded = {}
    loads = {}
    C_AddOns = {
      IsAddOnLoaded = function(name) return loaded[name] == true end,
      LoadAddOn = function(name)
        loads[#loads + 1] = name
        if name == "MarketSyncData_Classic_pagle" then
          loaded[name] = true
          MarketSyncDataDB["pagle@CrossFaction"] = { ["2589"] = { m = 77, q = 5, t = 1 } }
        elseif name == "MarketSyncData_Classic_old-blanchy" then
          loaded[name] = true
          MarketSyncDataDB["old-blanchy@CrossFaction"] = { ["2589"] = { m = 55, q = 5, t = 1 } }
        end
      end,
    }
    MarketSyncDataDB = {}
    MarketSyncData = { flavor = "classic", Index = {
      ["pagle@CrossFaction"] = { addon = "MarketSyncData_Classic_pagle", partition = "pagle@CrossFaction" },
      ["old-blanchy@CrossFaction"] = { addon = "MarketSyncData_Classic_old-blanchy", partition = "old-blanchy@CrossFaction" },
    }, RealmPartitions = { pagle = "pagle@CrossFaction", nazgrim = "pagle@CrossFaction", oldblanchy = "old-blanchy@CrossFaction" } }
  `);
  run2(fs.readFileSync(path.join(__dirname, '../MarketSyncData/Core.lua'), 'utf8'));
  run2(`
    local rec = MarketSyncData.GetPrice(2589)
    assert(rec and rec.m == 77, "Nazgrim reads the Pagle auction house")
    assert(#loads == 1 and loads[1] == "MarketSyncData_Classic_pagle", "only the character's own pack is loaded")
    realmName = "Old Blanchy"
    rec = MarketSyncData.GetPrice(2589)
    assert(rec and rec.m == 55, "a realm name with a space matches its hyphenated slug")
    assert(MarketSyncData.EnsurePack() == true, "EnsurePack loads the character's pack")
    realmName = "Unknown Realm"
    assert(MarketSyncData.GetPrice(2589) == nil, "an unknown realm has no pack price")
    function GetBuildInfo() return "12.0.1", "1", "Dec 2026", 120001 end
    MarketSyncData.flavor = "retail"
    MarketSyncData.Index["region@Commodities"] = { addon = "MarketSyncData_Retail_us", partition = "region@Commodities" }
    MarketSyncDataDB["region@Commodities"] = { ["190320"] = { m = 9, q = 1, t = 1 } }
    local prices, label = MarketSyncData.GetCurrentMarketPrices()
    assert(prices and prices["190320"].m == 9 and label == "region / Commodities", "Retail reads region commodities")
    assert(loads[#loads] == "MarketSyncData_Retail_us", "Retail loads its region pack")
    print("Fengari Lua test passed! Classic and Retail resolve their pack through the index.")
  `);
}
