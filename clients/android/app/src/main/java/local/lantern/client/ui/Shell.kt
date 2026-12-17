package local.lantern.client.ui

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import local.lantern.client.playback.PlayerScreen
import local.lantern.client.ui.components.AvatarTint
import local.lantern.client.ui.components.LanternChip
import local.lantern.client.ui.components.LanternIcon
import local.lantern.client.ui.components.LanternIconImage
import local.lantern.client.ui.components.LanternSecondaryButton
import local.lantern.client.ui.components.LanternSheet
import local.lantern.client.ui.components.LanternText
import local.lantern.client.ui.components.LanternWordmark
import local.lantern.client.ui.components.ProfileAvatarFace
import local.lantern.client.ui.theme.FOCUS_MILLIS
import local.lantern.client.ui.theme.LanternTheme
import local.lantern.client.ui.theme.lanternFocus

enum class ShellTab(val label: String, val tag: String, val icon: LanternIcon) {
    Home("Home", "tab-home", LanternIcon.Home),
    Library("Library", "tab-library", LanternIcon.Library),
    LiveTv("Live TV", "tab-tv", LanternIcon.Tv),
    Saved("Saved", "tab-saved", LanternIcon.Bookmark),
}

@Composable
fun MainActivity.Shell(
    page: MainActivity.Page,
    active: ShellTab,
    title: String,
    showChrome: Boolean = true,
    onSearch: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    val colors = LanternTheme.colors
    val formFactor = LanternTheme.formFactor
    val profile = app.profile
    val nome = profile?.name.orEmpty()
    var profileMenu by remember(page.gen) { mutableStateOf(false) }
    if (!showChrome) {
        Box(
            Modifier
                .fillMaxSize()
                .background(colors.bg)
                .semantics { testTagsAsResourceId = true },
        ) {
            content()
            NoticeStack(page, Modifier.align(Alignment.TopCenter).statusBarsPadding())
        }
        if (profileMenu) {
            ProfileMenu(onDismiss = { profileMenu = false })
        }
        return
    }
    Box(
        Modifier
            .fillMaxSize()
            .background(colors.bg)
            .semantics { testTagsAsResourceId = true },
    ) {
        if (formFactor.tv) {
            var railFocused by remember { mutableStateOf(false) }
            val railWidth by animateDpAsState(if (railFocused) 240.dp else 72.dp, tween(FOCUS_MILLIS), label = "railWidth")
            val initial = remember(page.gen, active) { FocusRequester() }
            LaunchedEffect(page.gen, active) {
                runCatching { initial.requestFocus() }
            }
            Row(Modifier.fillMaxSize()) {
                Column(
                    Modifier
                        .width(railWidth)
                        .fillMaxHeight()
                        .background(colors.surface1)
                        .focusGroup()
                        .onFocusChanged { railFocused = it.hasFocus }
                        .padding(horizontal = 8.dp, vertical = 16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    RailProfile(nome, profile?.avatar, railFocused && railWidth > 120.dp) { profileMenu = true }
                    Spacer(Modifier.height(6.dp))
                    for (tab in ShellTab.entries) {
                        RailItem(
                            tab = tab,
                            active = tab == active,
                            expanded = railWidth > 120.dp,
                            modifier = if (tab == active) Modifier.focusRequester(initial) else Modifier,
                            onClick = { navigateTo(tab) },
                        )
                    }
                }
                Column(Modifier.weight(1f).fillMaxHeight()) {
                    UnsavedBanner(page, formFactor.tv)
                    NoticeStack(page)
                    Box(Modifier.weight(1f).fillMaxWidth()) { content() }
                }
            }
        } else {
            Column(Modifier.fillMaxSize()) {
                TopBar(
                    active = active,
                    title = title,
                    profileName = nome,
                    avatar = profile?.avatar,
                    onSearch = onSearch,
                    onProfile = { profileMenu = true },
                )
                UnsavedBanner(page, false)
                NoticeStack(page)
                Box(Modifier.weight(1f).fillMaxWidth()) { content() }
                BottomBar(active = active) { navigateTo(it) }
            }
        }
        if (profileMenu) ProfileMenu(onDismiss = { profileMenu = false })
    }
}

private fun MainActivity.navigateTo(tab: ShellTab) {
    lastTab = tab
    when (tab) {
        ShellTab.Home -> go { home() }
        ShellTab.Library -> go { library() }
        ShellTab.LiveTv -> go { channels() }
        ShellTab.Saved -> go { saved() }
    }
}

@Composable
private fun MainActivity.ProfileMenu(onDismiss: () -> Unit) {
    val profile = app.profile
    val colors = LanternTheme.colors
    val type = LanternTheme.type
    LanternSheet("Profile", onDismiss = onDismiss) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            ProfileAvatarFace(AvatarTint.of(profile?.avatar), 56.dp, cornerRadius = 12.dp)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                LanternText(profile?.name.orEmpty(), style = type.title)
                val detail = listOfNotNull(
                    profile?.ageLimit?.let { "Up to age $it" },
                    profile?.accountName?.takeIf { it.isNotBlank() },
                ).joinToString(" · ")
                if (detail.isNotEmpty()) LanternText(detail, style = type.meta, color = colors.muted)
            }
        }
        LanternSecondaryButton("Switch profile", { onDismiss(); switchProfile() }, Modifier.fillMaxWidth())
        LanternSecondaryButton("Servers", { onDismiss(); go { openServers() } }, Modifier.fillMaxWidth())
        LanternSecondaryButton("Disconnect", { onDismiss(); disconnect() }, Modifier.fillMaxWidth(), danger = true)
        LanternSecondaryButton("Close", onDismiss, Modifier.fillMaxWidth())
    }
}

@Composable
private fun TopBar(
    active: ShellTab,
    title: String,
    profileName: String,
    avatar: String?,
    onSearch: (() -> Unit)?,
    onProfile: () -> Unit,
) {
    val colors = LanternTheme.colors
    val dimens = LanternTheme.dimens
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.bg)
            .statusBarsPadding()
            .height(48.dp)
            .padding(horizontal = dimens.gutter),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.weight(1f)) {
            if (active == ShellTab.Home) {
                LanternWordmark(textSize = 22.sp, flameSize = 20.dp)
            } else {
                LanternText(title, style = LanternTheme.type.title, maxLines = 1)
            }
        }
        if (onSearch != null) {
            SearchAction(onSearch)
        }
        ProfileAction(profileName, avatar, onProfile)
    }
}

@Composable
private fun SearchAction(onClick: () -> Unit) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    Box(
        Modifier
            .lanternFocus(source, 999.dp, focusedScale = 1.04f)
            .size(44.dp)
            .clip(CircleShape)
            .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Search the library" }
            .testTag("home-search"),
        contentAlignment = Alignment.Center,
    ) {
        LanternIconImage(LanternIcon.Search, tint = colors.textSecondary, size = 22.dp)
    }
}

@Composable
private fun ProfileAction(profileName: String, avatar: String?, onClick: () -> Unit) {
    val source = remember { MutableInteractionSource() }
    Box(
        Modifier
            .lanternFocus(source, 999.dp, focusedScale = 1.04f)
            .size(44.dp)
            .clip(CircleShape)
            .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Profile: $profileName" }
            .testTag("profile-menu"),
        contentAlignment = Alignment.Center,
    ) {
        ProfileAvatarFace(AvatarTint.of(avatar), 34.dp, cornerRadius = 9.dp)
    }
}

@Composable
private fun RailProfile(name: String, avatar: String?, expanded: Boolean, onClick: () -> Unit) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(10.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .height(60.dp)
            .lanternFocus(source, 10.dp, focusedScale = 1f)
            .clip(shape)
            .clickable(source, ripple(color = Color.White), role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Profile: $name" }
            .testTag("profile-menu")
            .padding(horizontal = if (expanded) 12.dp else 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
    ) {
        ProfileAvatarFace(AvatarTint.of(avatar), 38.dp, cornerRadius = 10.dp)
        if (expanded) LanternText(name, style = LanternTheme.type.cardTitle, color = colors.text, maxLines = 1)
    }
}

@Composable
private fun RailItem(tab: ShellTab, active: Boolean, expanded: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val colors = LanternTheme.colors
    val source = remember { MutableInteractionSource() }
    val shape = RoundedCornerShape(10.dp)
    val ink = if (active) colors.amber else colors.textSecondary
    Row(
        modifier
            .fillMaxWidth()
            .height(54.dp)
            .lanternFocus(source, 10.dp, focusedScale = 1f)
            .clip(shape)
            .drawBehind { drawRect(if (active) colors.amberTint else Color.Transparent) }
            .clickable(source, ripple(color = Color.White), role = Role.Tab, onClick = onClick)
            .semantics {
                selected = active
                contentDescription = tab.label
            }
            .testTag(tab.tag)
            .padding(horizontal = if (expanded) 14.dp else 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
    ) {
        LanternIconImage(tab.icon, tint = ink, size = 24.dp, filled = active)
        if (expanded) LanternText(tab.label, style = LanternTheme.type.label, color = ink, maxLines = 1)
    }
}

@Composable
private fun BottomBar(active: ShellTab, onSelect: (ShellTab) -> Unit) {
    val colors = LanternTheme.colors
    Column(
        Modifier
            .fillMaxWidth()
            .background(colors.surface1)
            .navigationBarsPadding(),
    ) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(colors.lineStrong))
        Row(
            Modifier.fillMaxWidth().height(64.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for (tab in ShellTab.entries) {
                val isActive = tab == active
                val ink = if (isActive) colors.amber else colors.muted
                val source = remember { MutableInteractionSource() }
                Column(
                    Modifier
                        .weight(1f)
                        .height(64.dp)
                        .clickable(source, ripple(color = Color.White), role = Role.Tab) { onSelect(tab) }
                        .semantics {
                            selected = isActive
                            contentDescription = tab.label
                        }
                        .testTag(tab.tag),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Box(
                        Modifier
                            .width(24.dp)
                            .height(3.dp)
                            .clip(CircleShape)
                            .background(if (isActive) colors.amber else Color.Transparent),
                    )
                    Spacer(Modifier.height(6.dp))
                    LanternIconImage(tab.icon, tint = ink, size = 22.dp, filled = isActive)
                    Spacer(Modifier.height(3.dp))
                    LanternText(tab.label, style = LanternTheme.type.meta, color = ink, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun MainActivity.NoticeStack(page: MainActivity.Page, modifier: Modifier = Modifier) {
    val colors = LanternTheme.colors
    val notice = page.notice
    if (notice.isNotEmpty()) {
        Box(
            modifier
                .fillMaxWidth()
                .background(colors.surface2)
                .padding(horizontal = LanternTheme.dimens.gutter, vertical = 8.dp)
                .testTag("screen-notice"),
        ) {
            LanternText(notice, style = LanternTheme.type.meta, color = colors.amber, maxLines = 3)
        }
    }
}

@Composable
private fun MainActivity.UnsavedBanner(page: MainActivity.Page, tv: Boolean) {
    val colors = LanternTheme.colors
    val origin = app.origin
    val profileId = app.profile?.id
    val entry = remember(page.gen, origin, profileId) {
        if (origin == null || profileId == null) null
        else PlayerScreen.unsaved[origin]?.takeIf { it.profileId == profileId }
    }
    var hidden by remember(page.gen) { mutableStateOf(false) }
    if (entry == null || hidden) return
    val gutter = if (tv) 48.dp else 16.dp
    Column(
        Modifier
            .fillMaxWidth()
            .background(colors.surface2)
            .padding(horizontal = gutter, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        LanternText("Your last playback position could not be saved.", style = LanternTheme.type.meta, color = colors.amber, maxLines = 2)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            LanternChip("Retry", selected = false, onClick = {
                page.launch {
                    try {
                        call(page, profileId) { api -> api.obj(entry.request.first, "POST", entry.request.second, profileId) }
                        if (origin != null && PlayerScreen.unsaved[origin] === entry) PlayerScreen.unsaved.remove(origin)
                        if (page.live) {
                            hidden = true
                            page.say("Position saved.")
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (page.live) page.say(messageOf(e))
                    }
                }
            })
            LanternChip("Dismiss", selected = false, onClick = {
                if (origin != null && PlayerScreen.unsaved[origin] === entry) PlayerScreen.unsaved.remove(origin)
                hidden = true
            })
        }
    }
}
