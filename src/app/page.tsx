import { MapClient } from './map-client'

export const dynamic = 'force-dynamic'

export default function HomePage() {
    const renderer = process.env.MAP_RENDERER === 'amap' ? 'amap' : 'osm'
    const rawAmapStyle = process.env.AMAP_MAP_STYLE?.trim()
    const amapMapStyle = rawAmapStyle ? (rawAmapStyle.startsWith('amap://') ? rawAmapStyle : `amap://styles/${rawAmapStyle}`) : 'amap://styles/whitesmoke'
    return <MapClient renderer={renderer} googleJsKey={renderer === 'amap' ? process.env.GOOGLE_JS_KEY || process.env.GOOGLE_API_KEY || '' : ''} amapJsKey={process.env.AMAP_JS_KEY || ''} amapSecurityCode={process.env.AMAP_JS_SECURITY_CODE || ''} amapMapStyle={amapMapStyle} routeProvider="regional-v1" />
}
