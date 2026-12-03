package local.lantern.client.net

internal fun firstLaunchHome(saved: ServerOrigin?, suggestion: String?, configured: String): ServerOrigin? {
    if (saved != null || suggestion != null) return null
    return ServerOrigin.parse(configured, allowLocalCleartext = false).origin
}
