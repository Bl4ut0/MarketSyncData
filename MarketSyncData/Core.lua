-- ============================================================================
-- MarketSyncData - Core AddOn & Integration Layer
-- ============================================================================
-- Serves as the data delivery container for MarketSync.
-- Pre-seeds MarketSync with authoritative auction snapshots compiled daily.
-- ============================================================================

local ADDON_NAME, ns = ...
MarketSyncData = MarketSyncData or {}
local MSD = MarketSyncData

MSD.version = "1.0.0"
MSD.generatedAt = 0

-- Global database container populated by MarketSyncData.lua
-- Structure: MarketSyncDataDB[partitionKey][itemKey] = { m = minPrice, q = quantity, t = timestamp }
MarketSyncDataDB = MarketSyncDataDB or {}

local function Log(msg)
    if DEFAULT_CHAT_FRAME then
        DEFAULT_CHAT_FRAME:AddMessage("|cFF00FF00[MarketSyncData]|r " .. tostring(msg))
    end
end

local FLAVOR_INTERFACES = {
    forever = { [16001] = true },
    anniversary = { [20506] = true, [20505] = true, [11509] = true, [11508] = true },
    classicEra = { [11509] = true, [11508] = true },
    classic = { [50503] = true, [38000] = true, [20506] = true, [20505] = true },
    retail = { [120107] = true, [120105] = true, [120100] = true, [120007] = true, [120005] = true, [120001] = true, [120000] = true },
}

local function IsClientFlavorCompatible(packFlavor)
    if not packFlavor or packFlavor == "" then return true end
    if not GetBuildInfo then return true end
    local rawInterface = select(4, GetBuildInfo())
    local interface = tonumber(rawInterface)
    if not interface then return true end
    local allowed = FLAVOR_INTERFACES[packFlavor]
    if not allowed then return true end
    if allowed[interface] then return true end
    if packFlavor == "retail" and interface >= 100000 then return true end
    return false, interface
end

-- Realm names are compared as lowercase letters and digits only, the same form
-- Index.lua uses ("Old Blanchy", "OldBlanchy" and "old-blanchy" all match).
function MSD.NormalizeRealm(name)
    return (string.lower(tostring(name or "")):gsub("[^%w]", ""))
end

-- Prefix on every partition key and pack for the client's region: "" for US (and Oceanic
-- realms), or "eu_", "kr_", "tw_". One core addon serves every region; the build's Index maps
-- the prefixed keys to their packs, so a player only ever loads a pack for their own region.
function MSD.RegionPrefix()
    local name = type(GetCurrentRegionName) == "function" and GetCurrentRegionName() or nil
    name = string.lower(tostring(name or ""))
    if name == "eu" or name == "kr" or name == "tw" then return name .. "_" end
    return ""
end

-- Each Forever pack is its own LoadOnDemand addon named MarketSyncData_Forever_<ruleset>_<faction>.
-- Loading one is one-way until /reload, so only the character's own pack is loaded by default.
function MSD.PackAddonName(ruleset, faction)
    return "MarketSyncData_Forever_" .. tostring(ruleset) .. "_" .. tostring(faction)
end

local function LoadAddonByName(name)
    if type(name) ~= "string" or name == "" then return false end
    local api = C_AddOns or {}
    local isLoaded = api.IsAddOnLoaded or IsAddOnLoaded
    if type(isLoaded) == "function" and isLoaded(name) then return true end
    local load = api.LoadAddOn or LoadAddOn
    if type(load) ~= "function" then return false end
    pcall(load, name)
    return type(isLoaded) == "function" and isLoaded(name) == true or false
end

-- Loads the pack that holds a partition, using Index.lua (written by the build).
-- Returns true when the pack is loaded. Unsplit builds have no Index and need no load.
function MSD.LoadPackFor(partition)
    local entry = type(MSD.Index) == "table" and MSD.Index[partition]
    local addon = type(entry) == "table" and entry.addon or entry
    if not addon and MSD.flavor == "forever" and partition then
        local ruleset, faction = tostring(partition):match("^(.-)@(.+)$")
        if ruleset then addon = MSD.PackAddonName(ruleset, faction) end
    end
    return LoadAddonByName(addon)
end

-- Loads the pack for a ruleset and faction. Returns true when its data is available.
function MSD.EnsureForeverPack(ruleset, faction)
    if not ruleset or not faction then return false end
    return MSD.LoadPackFor(ruleset .. "@" .. faction)
end

-- This character's market: the partition key that holds its prices, a label, and
-- a fallback key for older unsplit builds. Returns nil and a reason when unknown.
function MSD.ResolveMarket()
    local realm = MarketSync and MarketSync.GetAuctionRealm and MarketSync.GetAuctionRealm()
        or (GetNormalizedRealmName and GetNormalizedRealmName())
    if not realm or realm == "" then
        realm = GetRealmName and GetRealmName()
    end
    local faction = UnitFactionGroup and UnitFactionGroup("player")
    if MSD.flavor == "forever" and MarketSync and MarketSync.GetForeverAuctionRuleset then
        realm = MarketSync.GetForeverAuctionRuleset() or realm
    elseif MSD.flavor == "retail" then
        return MSD.RegionPrefix() .. "region@Commodities", "region / Commodities"
    elseif MSD.flavor == "classic" then
        faction = "CrossFaction"
    end
    if not realm or realm == "" or (faction ~= "Alliance" and faction ~= "Horde" and faction ~= "CrossFaction") then
        return nil, nil, nil, "The current auction market is unavailable"
    end
    local suffix = "@" .. faction
    local pre = MSD.RegionPrefix()
    if MSD.flavor == "classic" then
        -- Connected realms share one auction house, stored under its first realm.
        local partition = type(MSD.RealmPartitions) == "table" and MSD.RealmPartitions[pre .. MSD.NormalizeRealm(realm)]
        if partition then return partition, realm .. " / CrossFaction" end
    end
    local slug = realm:lower():gsub("[%s']", "")
    return pre .. realm .. suffix, realm .. " / " .. faction, slug .. suffix
end

-- Loads this character's pack. MarketSync calls this before reading prices.
function MSD.EnsurePack()
    local partition = MSD.ResolveMarket()
    if not partition then return false end
    if type(MSD.Index) ~= "table" and MSD.flavor ~= "forever" then return true end
    return MSD.LoadPackFor(partition)
end

function MSD.GetCurrentMarketPrices()
    local compat, iface = IsClientFlavorCompatible(MSD.flavor)
    if not compat then
        return nil, nil, string.format("DataPack flavor '%s' does not match client interface %s", tostring(MSD.flavor), tostring(iface))
    end
    local partition, label, fallback, reason = MSD.ResolveMarket()
    if not partition then return nil, nil, reason end
    if type(MSD.Index) == "table" or MSD.flavor == "forever" then
        MSD.LoadPackFor(partition)
    end
    local prices = MarketSyncDataDB[partition] or (fallback and MarketSyncDataDB[fallback])
    return prices, label
end

-- Price record for one item in this character's market, or nil. Loads this
-- character's Forever pack the first time (load on demand).
function MSD.GetPrice(itemKey)
    local prices = MSD.GetCurrentMarketPrices()
    local rec = type(prices) == "table" and itemKey ~= nil and prices[tostring(itemKey)]
    return type(rec) == "table" and rec or nil
end

-- Pack rows are no longer copied into MarketSync's saved GuildData. Copies
-- were shared by guild sync and uploads as if they were scans, and they kept
-- the pack in memory twice. MarketSync reads the pack directly, only for
-- items nobody has scanned. Kept as a no-op for older MarketSync versions.
function MSD.InjectIntoMarketSync()
    return true, 0, 0
end