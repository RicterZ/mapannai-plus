import { tripMarkerNotePatchSchema } from '@/lib/trips/trip-marker-note'
import { getTripMarkerNote, updateTripMarkerNote } from '@/lib/db/trip-marker-note-service'
import { resolveMarkerTitle } from '@/lib/places/marker-title'
import { tripDestinationSchema, tripDestinationsSchema } from '@/lib/trips/destination'
/**
 * MCP Trip Tools
 * Trip and TripDay management exposed as MCP tools
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
    getAllTrips,
    getTripById,
    upsertTrip,
    deleteTrip,
    getAllTripDays,
    getTripDays,
    getDayById,
    upsertTripDay,
    editDayChain,
    setTripMarker,
} from '@/lib/db/trip-service'
import {
    getMarkerById,
    upsertMarker,
    findNearbyMarker,
    generateCoordinateHash,
} from '@/lib/db/marker-service'
import { createRouteChain, updateRouteChain, deleteRouteChain } from '@/lib/db/route-chain-service'
import { stopPatchSchema, legPatchSchema } from '@/lib/trips/route-chain-schema'
import { Trip, TripDay } from '@/types/trip'
import { v4 as uuidv4 } from 'uuid'
import { getDb } from '@/lib/db'
import { idempotentOperation } from '@/lib/db/idempotent-operation'

export function registerTripTools(server: McpServer) {

    server.tool('get_trip_marker_note', '读取指定旅行中某地点的“行程笔记”（该旅行专属，界面显示在“行程笔记”标签下）；note 为 null 表示尚无。地点笔记只存在于行程维度。',
        { tripId: z.string(), markerId: z.string() }, async ({ tripId, markerId }) => {
            if (!getTripById(tripId) || !getMarkerById(markerId)) throw new Error('旅行或地点不存在')
            return { content: [{ type: 'text', text: JSON.stringify({ note: getTripMarkerNote(tripId, markerId) }) }] }
        })
    server.tool('update_trip_marker_note', '写入某次旅行专属的“行程笔记”：活动、门票、当次日程/时间、照片、心得等只与这趟旅行有关的内容都写这里，而不是 update_marker；可改该旅行内的显示标题、独立封面headerImage和富文本正文，省略保留，null清除，标题正文封面全空时删除笔记但保留地点与安排。先读取并传expectedUpdatedAt防止覆盖。可为已移出日程地点保留旅行笔记。',
        { tripId: z.string(), markerId: z.string(), ...tripMarkerNotePatchSchema.shape }, async ({ tripId, markerId, ...patch }) => ({
            content: [{ type: 'text', text: JSON.stringify({ note: updateTripMarkerNote(tripId, markerId, patch) }) }],
        }))

    // list_trips
    server.tool(
        'list_trips',
        '获取所有旅行列表，包含每次旅行的天数和地点数量',
        {},
        async () => {
            const trips = getAllTrips()
            const days = getAllTripDays()
            const result = trips
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                .map(trip => {
                    const tripDays = days.filter(d => d.tripId === trip.id)
                    const totalMarkers = new Set([...tripDays.flatMap(d => d.markerIds), ...(trip.markerIds ?? []), ...(trip.markerNotes ?? []).map(note => note.markerId)]).size
                    return {
                        id: trip.id,
                        name: trip.name,
                        destinations: trip.destinations,
                        destination: trip.destination,
                        startDate: trip.startDate,
                        endDate: trip.endDate,
                        dayCount: tripDays.length,
                        markerCount: totalMarkers,
                    }
                })
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
        }
    )

    // get_trip_detail
    server.tool(
        'get_trip_detail',
        '获取单次旅行详情，旅行 markerIds 是未分配日期的地点；包含每天 markerIds、兼容 chains 和 routeChains（稳定路线ID、stops访问ID及游览时间/时长、legs交通方式/车次号/备注）；修改或删除路线前用此工具获取最新链索引',
        { tripId: z.string().describe('旅行 ID') },
        async ({ tripId }) => {
            const trip = getTripById(tripId)
            if (!trip) throw new Error(`旅行不存在: ${tripId}`)

            const tripDays = getTripDays(tripId)
            const result = { ...trip, days: tripDays }
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
        }
    )

    // create_trip
    server.tool(
        'create_trip',
        '创建一次新旅行，并根据日期范围自动生成每天的行程（TripDay）',
        {
            destinations: tripDestinationsSchema.optional().describe('多个目标省市，按访问顺序保存搜索返回的名称和中心坐标；优先于旧 destination'),
            destination: tripDestinationSchema.optional().describe('目标省市名称和 WGS-84 中心坐标，须使用搜索返回的真实坐标'),
            name: z.string().describe('旅行名称，例如「东京2024春」'),
            startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('开始日期 YYYY-MM-DD'),
            endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('结束日期 YYYY-MM-DD'),
            dayTitles: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), title: z.string().trim().min(1).max(100) }).strict()).optional().describe('可选每日文艺标题，日期必须在旅行内且不重复；省略兼容旧客户端'),
            operationId: z.string().min(1).max(200).optional().describe('可选幂等操作ID；同一操作重试复用，修改参数必须使用新ID'),
        },
        async ({ operationId, ...args }) => idempotentOperation('create_trip', operationId, args, () => {
            const { name, startDate, endDate, destination, destinations, dayTitles } = args
            if (startDate > endDate) throw new Error('开始日期不能晚于结束日期')
            const now = new Date().toISOString()
            const tripId = `trip_${uuidv4()}`

            const selectedDestinations = destinations ?? (destination ? [destination] : [])
            const trip: Trip = {
                id: tripId, name, startDate, endDate,
                destinations: selectedDestinations, destination: selectedDestinations[0] ?? null,
                createdAt: now, updatedAt: now,
            }

            const days: TripDay[] = []
            const cursor = new Date(startDate)
            const end = new Date(endDate)
            while (cursor <= end) {
                days.push({
                    id: `day_${uuidv4()}`,
                    tripId,
                    date: cursor.toISOString().slice(0, 10),
                    markerIds: [],
                    chains: [],
                })
                cursor.setDate(cursor.getDate() + 1)
            }

            const titles = new Map<string, string>()
            for (const item of dayTitles ?? []) {
                if (titles.has(item.date) || !days.some(day => day.date === item.date)) throw new Error('每日标题日期重复或不属于旅行')
                titles.set(item.date, item.title)
            }
            days.forEach(day => { day.title = titles.get(day.date) })
            getDb().transaction(() => {
                upsertTrip(trip)
                days.forEach(d => upsertTripDay(d))
            })()

            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({ ...trip, days }, null, 2),
                }],
            }
        })
    )

    server.tool(
        'update_trip_day',
        '仅修改已有行程日标题，保留日期、成员、路线及全部访问交通安排；null 清除标题',
        { tripId: z.string(), dayId: z.string(), title: z.string().trim().min(1).max(100).nullable() },
        async ({ tripId, dayId, title }) => {
            const day = getDb().transaction(() => {
                const current = getDayById(dayId)
                if (!current || current.tripId !== tripId) throw new Error('行程日不属于此旅行')
                getDb().prepare('UPDATE trip_days SET title = ? WHERE id = ?').run(title, dayId)
                return getDayById(dayId)!
            })()
            return { content: [{ type: 'text', text: JSON.stringify(day) }] }
        }
    )

    // add_day_to_trip
    server.tool(
        'add_day_to_trip',
        '手动为旅行添加一天',
        {
            tripId: z.string().describe('旅行 ID'),
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('日期 YYYY-MM-DD'),
            title: z.string().optional().describe('当天自定义标题'),
        },
        async ({ tripId, date, title }) => {
            const day: TripDay = { id: `day_${uuidv4()}`, tripId, date, title, markerIds: [], chains: [] }
            upsertTripDay(day)
            return { content: [{ type: 'text', text: JSON.stringify(day, null, 2) }] }
        }
    )

    server.tool(
        'assign_marker_to_trip',
        '将已有地点收藏到旅行但暂不分配日期，不创建行程日或路线；已属于该旅行某日的地点不能重复加入待分配列表。',
        { tripId: z.string().describe('旅行 ID'), markerId: z.string().describe('已有地点 ID') },
        async ({ tripId, markerId }) => ({ content: [{ type: 'text', text: JSON.stringify(setTripMarker(tripId, markerId, true)) }] })
    )
    server.tool(
        'remove_marker_from_trip',
        '移除旅行中未分配日期的地点归属，保留地点本身，不影响其他旅行或每日安排。',
        { tripId: z.string().describe('旅行 ID'), markerId: z.string().describe('未分配日期的地点 ID') },
        async ({ tripId, markerId }) => ({ content: [{ type: 'text', text: JSON.stringify(setTripMarker(tripId, markerId, false)) }] })
    )

    // assign_marker_to_day
    server.tool(
        'assign_marker_to_day',
        '将已有 marker 加入旅行的某天行程',
        {
            tripId: z.string().describe('旅行 ID'),
            dayId: z.string().describe('天 ID（来自 get_trip_detail）'),
            markerId: z.string().describe('Marker ID'),
        },
        async ({ tripId, dayId, markerId }) => {
            const day = getDayById(dayId)
            if (!day || day.tripId !== tripId) throw new Error(`天不存在: ${dayId}`)

            if (!day.markerIds.includes(markerId)) {
                upsertTripDay({ ...day, markerIds: [...day.markerIds, markerId] })
            }

            return { content: [{ type: 'text', text: JSON.stringify({ success: true }) }] }
        }
    )

    // plan_trip_day
    server.tool(
        'plan_trip_day',
    '旅行规划工具：按名称批量创建地点 marker 并加入旅行的某一天。\n\n【地点名称与标题规则】places[].name 必须包含城市名用于搜索消歧（如「上海 虹桥新天地购物中心」「东京 浅草寺」），避免搜索返回错误地区的同名地点；但城市/地区前缀仅用于搜索消歧，最终保存的 Marker 标题只保留真实地点本名，不得添加自定义地区前缀、日期、编号或备注（地点自身正式名称包含地区名时保留，如「国家会展中心(上海)」「呼和浩特假日酒店」）。可传可选 title 指定保存标题；省略时优先使用地图搜索返回的规范地点名。\n\n【重点地点与重点行程】建链后若当天有特别关键、不能耽误或属于主要活动的访问/交通（不必每天都有），请调用 get_trip_detail 获取 chainId 与 stopId，再通过 update_day_chain 为对应 stops/legs 设置 isHighlight: true。\n\n【行程合理性校验 - 必须执行】所有地点创建完成后，计算同一天内任意两个成功定位的地点之间的直线距离。若存在两点距离超过 100 公里，必须停止并向用户报告：哪个地点疑似定位错误、其当前坐标是什么、距其他地点多远。不得默默忽略异常坐标继续规划。\n\n【错误处理】若某地点搜索失败（status: error），必须告知用户并建议换一个更精确的名称重试，不应跳过。',
        {
            tripId: z.string().describe('旅行 ID'),
            dayId: z.string().describe('天 ID'),
            provider: z.enum(['google', 'amap']).optional().describe('地点搜索后端，不填按区域自动选择，境内高德优先并回退 Google'),
            country: z.string().optional().default('CN').describe('限定搜索国家代码，默认 CN（中国）。规划其他国家时必须修改，例如 JP（日本）、KR（韩国）、US（美国）。填错会导致同名地点定位到错误国家。'),
            places: z.array(z.object({
                name: z.string().describe('用于地图搜索的地点关键词，必须包含城市/区域名以消歧（如「上海 虹桥新天地购物中心」「京都 金阁寺」）；此前缀仅用于搜索，不作为最终保存标题'),
                title: z.string().optional().describe('可选：最终保存的 Marker 标题，只保留真实地点本名，不得带自定义城市/地区前缀、日期或备注（名称本身含地区名时保留，如「国家会展中心(上海)」「呼和浩特假日酒店」）；省略时优先使用地图搜索返回的规范地点名'),
                iconType: z.enum(['activity', 'location', 'hotel', 'shopping', 'food', 'landmark', 'park', 'natural', 'culture', 'transit']),
                content: z.string().optional().describe('写入该旅行的“行程笔记”，HTML 格式（Tiptap 富文本）；已有不同的行程笔记时不覆盖并返回 noteWarning。'),
            })).min(1).describe('按访问顺序排列的地点列表。所有地点应在合理的同日游览范围内（任意两点距离不超过 100 公里）'),
        },
        async ({ tripId, dayId, country = 'CN', places, provider }) => {
            const day = getDayById(dayId)
            if (!day || day.tripId !== tripId) throw new Error(`天不存在: ${dayId}`)

            const { mapProviderFactory } = await import('@/lib/map/providers')
            const googleProvider = mapProviderFactory.createServiceProvider('search', provider)

            const results = []
            for (const place of places) {
                try {
                    const searchResults = await googleProvider.searchPlaces(place.name, undefined, country)
                    if (!searchResults?.length) throw new Error(`找不到: ${place.name}`)

                    const coordinates = searchResults[0].coordinates
                    const resolvedTitle = resolveMarkerTitle({
                        title: place.title,
                        searchResultName: searchResults[0].name,
                        fallbackName: place.name,
                    })
                    const coordinateHash = generateCoordinateHash(coordinates.longitude, coordinates.latitude)
                    const featureId = `coord_${coordinateHash}`

                    const saved = getDb().transaction(() => {
                        const existing = findNearbyMarker(coordinates.longitude, coordinates.latitude, 10)

                        let markerId = featureId
                        if (!existing) {
                            const now = new Date().toISOString()
                            upsertMarker(featureId, coordinates.longitude, coordinates.latitude, {
                                placeReferences: searchResults[0].placeReferences,
                                markdownContent: '',
                                headerImage: null,
                                address: searchResults[0].address || null,
                                iconType: place.iconType,
                                next: [],
                                metadata: {
                                    id: featureId, title: resolvedTitle,
                                    description: 'MCP 行程规划', isPublished: true,
                                    createdAt: now, updatedAt: now, coordinateHash,
                                },
                            })
                        } else {
                            markerId = existing.id as string
                        }

                        // Append to day (re-read for latest state)
                        const freshDay = getDayById(dayId)!
                        if (!freshDay.markerIds.includes(markerId)) {
                            upsertTripDay({ ...freshDay, markerIds: [...freshDay.markerIds, markerId] })
                        }

                        let noteWarning: string | undefined
                        if (place.content !== undefined) {
                            const note = getTripMarkerNote(tripId, markerId)
                            if (note?.content && note.content !== place.content) noteWarning = '地点已加入，已有旅行笔记未改；请先读取笔记再明确更新'
                            else updateTripMarkerNote(tripId, markerId, { content: place.content, expectedUpdatedAt: note?.updatedAt ?? null })
                        }
                        return {
                            name: place.name,
                            title: existing ? (existing.properties.metadata?.title || resolvedTitle) : resolvedTitle,
                            id: markerId,
                            status: existing ? 'existing' : 'created',
                            noteWarning,
                            coordinates,
                            placeReferences: getMarkerById(markerId)!.properties.placeReferences,
                        }
                    }).immediate()
                    results.push(saved)
                } catch (err) {
                    results.push({ name: place.name, id: null, status: 'error', error: err instanceof Error ? err.message : String(err) })
                }
            }

            // Build a single chain from all successfully placed markers (in order)
            const validIds = results.filter(r => r.id).map(r => r.id as string)
            if (validIds.length >= 2) {
                const finalDay = getDayById(dayId)!
                upsertTripDay({ ...finalDay, chains: [...(finalDay.chains ?? []), validIds] })
            }

            return { content: [{ type: 'text', text: JSON.stringify({ dayId, results }, null, 2) }] }
        }
    )

    // create_day_chain
    server.tool(
        'create_day_chain',
        '使用已有标记 ID 按顺序为某天新增一条行程链；不会创建新地点。尚未加入当天的标记会自动加入。若路线中有特别关键、不能耽误或属于主要活动的访问/交通（不必每天都有），可用返回的 routeChain.id 与 stops[].id 接着调用 update_day_chain 标记 isHighlight: true。',
        {
            tripId: z.string().describe('旅行 ID'),
            dayId: z.string().describe('天 ID（来自 get_trip_detail）'),
            markerIds: z.array(z.string()).min(2).describe('行程链中的标记 ID，按游览顺序排列，至少两次访问；允许ABA，不允许AA'),
            operationId: z.string().min(1).max(200).optional().describe('可选幂等操作ID，重试复用'),
        },
        async ({ operationId, ...args }) => idempotentOperation('create_day_chain', operationId, args, () => {
            const { tripId, dayId, markerIds } = args
            const { route, addedMarkerIds } = createRouteChain(tripId, dayId, markerIds)
            return { content: [{ type: 'text', text: JSON.stringify({ dayId, chain: markerIds, addedMarkerIds, routeChain: route }, null, 2) }] }
        })
    )

    // Existing route indices follow the latest get_trip_detail days[].chains array.
    const chainTarget = {
        tripId: z.string().describe('旅行 ID'),
        dayId: z.string().describe('天 ID'),
        chainId: z.string().optional().describe('优先使用 get_trip_detail 中 routeChains 的稳定路线 ID'),
        chainIndex: z.number().int().min(0).optional().describe('兼容旧客户端：chains 数组索引，从0开始。chainId 和 chainIndex 二选一；删除后索引变化'),
    }
    server.tool(
        'update_day_chain',
        '修改已有路线顺序、地点游览安排与路段交通安排，以及 stops.isHighlight 重点地点、legs.isHighlight 重点行程。规划行程时应主动为特别关键、不能耽误、属于主要活动的节点标重点（不必每天都有，宁缺毋滥）。优先传稳定 chainId；省略字段保留，时间/时长/车次号/note 传 null 清除。车次号独立放 serviceNumber。计划时长不影响寻路缓存，不自动排程。',
        {
            ...chainTarget,
            markerIds: z.array(z.string()).min(2).optional().describe('可选：修改后的完整地点顺序，至少两次访问，允许非相邻重复地点（ABA），禁止相邻重复（AA）；同地点已有访问按出现顺序复用'),
            stopIds: z.array(z.string().min(1)).min(1).optional().describe('已有访问ID的完整新顺序，可移除访问；与markerIds二选一，精确区分同地点多次访问'),
            stops: z.array(stopPatchSchema).optional().describe('可选：按访问stopId局部修改游览时间、停留分钟数、note、isHighlight重点地点（true标记，false/null取消，省略保留）'),
            legs: z.array(legPatchSchema).optional().describe('可选：按相邻访问ID修改交通、独立线路/车次号serviceNumber、出发时间、计划分钟数、note、isHighlight重点行程（true标记，false/null取消，省略保留）；remove=true清除交通安排'),
        },
        async ({ tripId, dayId, chainId, chainIndex, markerIds, stopIds, stops, legs }) => {
            const day = getDayById(dayId)
            if (!day || day.tripId !== tripId) throw new Error('行程日不存在')
            if ((chainId === undefined) === (chainIndex === undefined)) throw new Error('chainId和chainIndex须二选一')
            const id = chainId ?? day.routeChains?.[chainIndex!]?.id
            if (!id) throw new Error('路线不存在，请查询最新行程')
            const updated = updateRouteChain(tripId, dayId, id, { markerIds, stopIds, stops, legs })
            return { content: [{ type: 'text', text: JSON.stringify({ success: true, dayId, chainId: id, markerIds: updated.markerIds, chains: updated.chains, routeChains: updated.routeChains }) }] }
        }
    )
    server.tool(
        'delete_day_chain',
        '删除一条路线及其游览/交通安排，保留全部地点和当天成员。优先chainId；兼容chainIndex，删除后后续索引前移。',
        chainTarget,
        async ({ tripId, dayId, chainId, chainIndex }) => {
            if ((chainId === undefined) === (chainIndex === undefined)) throw new Error('chainId和chainIndex须二选一')
            const day = chainId !== undefined ? deleteRouteChain(tripId, dayId, chainId) : editDayChain(tripId, dayId, chainIndex!, null)
            return { content: [{ type: 'text', text: JSON.stringify({ success: true, dayId, deletedChainId: chainId, deletedChainIndex: chainIndex, markerIds: day.markerIds, chains: day.chains, routeChains: day.routeChains }) }] }
        }
    )

    // reorder_day_markers
    server.tool(
        'reorder_day_markers',
        '调整某天行程中 marker 的顺序',
        {
            tripId: z.string().describe('旅行 ID'),
            dayId: z.string().describe('天 ID'),
            markerIds: z.array(z.string()).describe('新的 marker 顺序（完整列表）'),
        },
        async ({ tripId, dayId, markerIds }) => {
            const day = getDayById(dayId)
            if (!day || day.tripId !== tripId) throw new Error(`天不存在: ${dayId}`)
            upsertTripDay({ ...day, markerIds })
            return { content: [{ type: 'text', text: JSON.stringify({ success: true, dayId, markerIds }) }] }
        }
    )

    // delete_trip
    server.tool(
        'delete_trip',
        '删除旅行及其所有天；默认保留地点，可显式同时删除仅属于一个旅行和一个日期的地点，共享地点跳过。',
        { tripId: z.string().describe('旅行 ID'), deleteExclusiveMarkers: z.boolean().optional().default(false).describe('同时删除独占地点，用户明确要求时开启；涉及多个旅行或多个日期的地点保留') },
        async ({ tripId, deleteExclusiveMarkers }) => {
            const days = getTripDays(tripId)
            // ON DELETE CASCADE handles trip_days cleanup automatically
            const result = deleteTrip(tripId, deleteExclusiveMarkers)
            return { content: [{ type: 'text', text: JSON.stringify({ success: true, deletedDays: days.length, ...result }) }] }
        }
    )
}
