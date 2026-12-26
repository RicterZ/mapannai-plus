import { resolveMarkerTitle } from '@/lib/places/marker-title'
import { placeReferencesPatchSchema } from '@/lib/places/place-references'
import type { PlaceReferences } from '@/types/place-references'
/**
 * MCP Marker Tools
 * Marker CRUD operations exposed as MCP tools
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { mapProviderFactory } from '@/lib/map/providers'
import { MarkerIconType } from '@/types/marker'
import {
    getAllMarkers,
    getMarkerById,
    upsertMarker,
    updateMarkerFields,
    deleteMarker,
    findNearbyMarker,
    generateCoordinateHash,
} from '@/lib/db/marker-service'

async function searchPlaceCoordinates(name: string, country: string = 'CN', provider?: 'google' | 'amap'): Promise<{ latitude: number; longitude: number; name?: string; address?: string; placeReferences?: PlaceReferences }> {
  const googleProvider = mapProviderFactory.createServiceProvider('search', provider)
  const results = await googleProvider.searchPlaces(name, undefined, country)
  if (!results || results.length === 0) {
    throw new Error(`找不到地点: ${name}`)
  }
  return {
    ...results[0].coordinates,
    name: results[0].name,
    address: results[0].address,
    placeReferences: results[0].placeReferences,
  }
}

export function registerMarkerTools(server: McpServer) {
  // list_markers
  server.tool(
    'list_markers',
    '获取地图上所有已保存的 marker（地点标记）列表，包含坐标、标题、图标类型和内容',
    {},
    async () => {
      const featureCollection = getAllMarkers()
      const markers = featureCollection.features
        .filter(f => f.id && f.geometry?.coordinates?.length >= 2)
        .map(f => {
          const props = f.properties || {}
          const meta = props.metadata || {}
          return {
            placeReferences: props.placeReferences ?? null,
            id: f.id,
            coordinates: {
              latitude: f.geometry.coordinates[1],
              longitude: f.geometry.coordinates[0],
            },
            title: meta.title || '未命名标记',
            iconType: props.iconType || 'location',
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
          }
        })

      return {
        content: [{ type: 'text', text: JSON.stringify(markers, null, 2) }],
      }
    }
  )

  // create_marker
  server.tool(
    'create_marker',
    '按地点名称搜索坐标并在地图上创建一个新的 marker。支持批量创建。【命名规范】places[].name 应包含城市名用于搜索消歧（如「上海 虹桥新天地购物中心」「东京 浅草寺」），但城市/地区前缀仅用于搜索消歧，最终保存的 Marker 标题只保留真实地点本名，不得添加自定义地区前缀、日期、编号或备注（地点自身正式名称包含地区名时保留，如「国家会展中心(上海)」「呼和浩特假日酒店」）。可传可选 title 显式指定保存标题；省略时优先使用地图搜索返回的规范地点名。批量创建同一天行程的地点时，创建完成后必须校验所有地点坐标：若任意两点之间直线距离超过 100 公里，需立即警告用户并说明哪些地点疑似定位错误，不应默默继续。',
    {
      places: z.array(z.object({
        name: z.string().describe('用于地图搜索的地点关键词，必须包含城市/地区名以消歧（如「上海 虹桥新天地购物中心」「大阪 道顿堀」）；此前缀仅用于搜索，不作为最终保存标题'),
        title: z.string().optional().describe('可选：最终保存的 Marker 标题，只保留真实地点本名，不得带自定义城市/地区前缀、日期或备注（名称本身含地区名时保留，如「国家会展中心(上海)」「呼和浩特假日酒店」）；省略时优先使用地图搜索返回的规范地点名'),
        iconType: z.enum(['activity', 'location', 'hotel', 'shopping', 'food', 'landmark', 'park', 'natural', 'culture', 'transit'])
          .describe('图标类型'),
      })).min(1).describe('要创建的地点列表（支持批量）'),
      provider: z.enum(['google', 'amap']).optional().describe('地点搜索后端，不填按区域自动选择，境内高德优先并回退 Google'),
      country: z.string().optional().default('CN').describe('限定搜索国家代码，默认 CN（中国）。规划其他国家时必须修改，例如 JP（日本）、KR（韩国）、US（美国）。填错会导致同名地点定位到错误国家。'),
    },
    async ({ places, country, provider }) => {
      const results = []
      for (const place of places) {
        try {
          const { placeReferences, name: searchResultName, ...coordinates } = await searchPlaceCoordinates(place.name, country, provider)
          const resolvedTitle = resolveMarkerTitle({
            title: place.title,
            searchResultName,
            fallbackName: place.name,
          })
          const coordinateHash = generateCoordinateHash(coordinates.longitude, coordinates.latitude)
          const featureId = `coord_${coordinateHash}`

          // 检查是否已存在（10米内去重）
          const existing = findNearbyMarker(coordinates.longitude, coordinates.latitude, 10)

          if (existing) {
            results.push({
              id: existing.id,
              name: place.name,
              title: existing.properties.metadata?.title || resolvedTitle,
              status: 'existing',
              placeReferences: existing.properties.placeReferences ?? null,
              coordinates: {
                latitude: existing.geometry.coordinates[1],
                longitude: existing.geometry.coordinates[0],
              },
            })
            continue
          }

          const now = new Date()
          const properties = {
            placeReferences,
            markdownContent: '',
            headerImage: null,
            address: coordinates.address || null,
            iconType: place.iconType as MarkerIconType,
            metadata: {
              id: featureId,
              title: resolvedTitle,
              description: 'MCP 创建的标记',
              createdAt: now.toISOString(),
              updatedAt: now.toISOString(),
              isPublished: true,
              coordinateHash,
            },
          }

          upsertMarker(featureId, coordinates.longitude, coordinates.latitude, properties)
          results.push({
            id: featureId,
            name: place.name,
            title: resolvedTitle,
            status: 'created',
            placeReferences: getMarkerById(featureId)!.properties.placeReferences,
            coordinates,
          })
        } catch (err) {
          results.push({
            name: place.name,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      }
    }
  )

  // update_marker
  server.tool(
    'update_marker',
    '更新地图上已有 marker 的资料：标题、图标类型或 POI 引用。地点不再有通用笔记，任何笔记内容都写入 update_trip_marker_note（显式 tripId）。',
    {
      placeReferences: placeReferencesPatchSchema.optional().describe('调用方声明的 POI 引用，服务端只校验结构、不验证真实性；省略保留，null 清空，对象按平台合并。不得编造 ID。'),
      markerId: z.string().describe('要更新的 marker ID'),
      title: z.string().optional().describe('新的标题（只保留真实地点本名，不得添加自定义城市/地区前缀、日期、编号或备注；名称本身含地区名时保留，如「国家会展中心(上海)」「呼和浩特假日酒店」）'),
      iconType: z.enum(['activity', 'location', 'hotel', 'shopping', 'food', 'landmark', 'park', 'natural', 'culture', 'transit'])
        .optional().describe('新的图标类型'),
    },
    async ({ markerId, title, iconType, placeReferences }) => {
      const updated = updateMarkerFields(markerId, { title, iconType, placeReferences })
      if (!updated) throw new Error(`未找到 marker: ${markerId}`)
      const now = new Date()

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: true, id: markerId, placeReferences: updated.properties.placeReferences, updatedAt: now.toISOString() }, null, 2),
        }],
      }
    }
  )

  // delete_marker
  server.tool(
    'delete_marker',
    '从地图上删除指定的 marker',
    {
      markerId: z.string().describe('要删除的 marker ID'),
    },
    async ({ markerId }) => {
      deleteMarker(markerId)

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ success: true, deleted: markerId }, null, 2),
        }],
      }
    }
  )
}
