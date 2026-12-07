// Google Cast Initialization
window['__onGCastApiAvailable'] = function(isAvailable) {
    if (isAvailable) {
        try {
            cast.framework.CastContext.getInstance().setOptions({
                receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
                autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
            });
            console.log("[Cast] Google Cast SDK initialized.");

            const ctx = cast.framework.CastContext.getInstance();
            const syncCastVisibility = () => {
                const w = document.getElementById('castWrapper');
                if (w) w.hidden = ctx.getCastState() === cast.framework.CastState.NO_DEVICES_AVAILABLE;
            };
            ctx.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, syncCastVisibility);
            document.addEventListener('DOMContentLoaded', syncCastVisibility);
            syncCastVisibility();
        } catch (e) {
            console.warn("[Cast] Init notice:", e);
        }
    }
};

// Global state
const appContainer = document.getElementById('appContainer');
const MEDIA_SOURCE = appContainer?.dataset.sourceType || 'youtube';
const API_BASE = appContainer?.dataset.apiBase || '/mm/api/video';
const MEDIA_DATABASE = appContainer?.dataset.database || 'youtube';
const mediaApi = path => `${API_BASE}${path}`;
let ytPlayer = null;
let currentTrackIndex = 0;
let playlistItems = [];
let activeChapters = [];
let pendingDeleteVideoId = null;
let tvMode = sessionStorage.getItem('mm_player_tv_mode') === 'true';
let tvSocket = null;
let tvState = null;
let tvAccessToken = null;
let pendingTvTransfer = null;
let tvAwaitingRevision = null;
let tvPlaybackMessage = '';
let tvConfirmationTimer = null;
document.body.classList.toggle('tv-mode', tvMode);

// Ensure YouTube API Script is loaded
(function loadYouTubeApi() {
    if (MEDIA_SOURCE !== 'youtube') return;
    window.onYouTubeIframeAPIReady = initMainPlayer;
    if (!window.YT) {
        const tag = document.createElement('script');
        tag.src = "https://www.youtube.com/iframe_api";
        const first = document.getElementsByTagName('script')[0];
        if (first && first.parentNode) {
            first.parentNode.insertBefore(tag, first);
        } else {
            document.head.appendChild(tag);
        }
    } else if (window.YT && window.YT.Player) {
        initMainPlayer();
    }
})();

// YouTube Player Factory
function initMainPlayer() {
    playlistItems = Array.from(document.querySelectorAll('.playlist-item'));
    if (MEDIA_SOURCE === 'local') return;
    if (!playlistItems.length) return;

    if (ytPlayer) return;

    const iframe = document.getElementById('main-yt-player');
    if (!iframe) return;

    try {
        ytPlayer = new YT.Player('main-yt-player', {
            playerVars: {
                'controls': 1,        // native on-video timeline + fullscreen
                'rel': 0,
                'modestbranding': 1,
                'playsinline': 1,
                'fs': 1,
                'origin': window.location.origin
            },
            events: {
                'onReady': onPlayerReady,
                'onStateChange': onPlayerStateChange,
                'onError': onPlayerError
            }
        });
    } catch (e) {
        console.warn("[Player] Note initializing YT.Player:", e);
    }
}

function parseChaptersFromItem(itemEl) {
    activeChapters = parseChapterTimestamps(itemEl?.getAttribute('data-chapters'));
    const chapterInput = document.getElementById('youtubeChapterInput');
    if (chapterInput) chapterInput.value = itemEl?.getAttribute('data-chapters') || '';
    const chapterStatus = document.getElementById('youtubeChapterStatus');
    if (chapterStatus) chapterStatus.textContent = '';
    ensureChapters(itemEl);
}

// One-time server lookup; the server marks chapter_checked so it never repeats
function ensureChapters(itemEl) {
    if (!itemEl || itemEl.dataset.chapterChecked !== '0' || itemEl.getAttribute('data-chapters')?.trim()) return;
    const dbId = itemEl.getAttribute('data-id');
    if (!dbId) return;
    itemEl.dataset.chapterChecked = 'pending';

    fetch(mediaApi(`/${dbId}/chapters`), { method: 'POST' })
        .then(r => r.json())
        .then(res => {
            if (!res.success) throw new Error(res.error || 'lookup failed');
            itemEl.setAttribute('data-chapters', res.chapter || '');
            itemEl.dataset.chapterChecked = '1';
            if (playlistItems[currentTrackIndex] === itemEl) {
                activeChapters = parseChapterTimestamps(res.chapter);
                const chapterInput = document.getElementById('youtubeChapterInput');
                if (chapterInput) chapterInput.value = res.chapter || '';
            }
            console.log(`[Chapters] ${activeChapters.length} chapter(s) for video ${dbId}`);
        })
        .catch(err => {
            itemEl.dataset.chapterChecked = '0';
            console.warn('[Chapters] lookup error:', err);
        });
}

function onPlayerReady(event) {
    console.log("[Player] YouTube API Player is Ready.");

    const isAudioOnly = document.getElementById('audioOnlyToggle')?.checked;
    if (isAudioOnly && typeof event.target.setPlaybackQuality === 'function') {
        event.target.setPlaybackQuality('small');
    }

    const continuousPlay = localStorage.getItem('mm_continuous_play') === 'true';
    if (!tvMode && continuousPlay && typeof event.target.playVideo === 'function') {
        event.target.playVideo();
    }
}

function setPlaybackButtonState(playing) {
    const playBtn = document.getElementById('mainPlayBtn');
    const eq = document.getElementById('mainEqualizer');
    if (playBtn) {
        playBtn.querySelector('.icon-play').style.display = playing ? 'none' : 'inline';
        playBtn.querySelector('.icon-pause').style.display = playing ? 'inline' : 'none';
    }
    if (eq) eq.classList.toggle('playing', playing);
}

function onPlayerStateChange(event) {
    if (tvMode) return;
    const isAudioOnly = document.getElementById('audioOnlyToggle')?.checked;
    const activeCard = document.getElementById('activeVideoCard');

    if (isAudioOnly && event.data === YT.PlayerState.PLAYING) {
        if (typeof event.target.setPlaybackQuality === 'function') {
            event.target.setPlaybackQuality('small');
        }
    }

    if (event.data === YT.PlayerState.PLAYING) {
        localStorage.setItem('mm_continuous_play', 'true');
        setPlaybackButtonState(true);

        checkAndUpdateMetadata(activeCard);
    } else {
        setPlaybackButtonState(false);
    }

    // Auto-advance to next track on video end (No suggestion screen shown)
    if (event.data === YT.PlayerState.ENDED) {
        playNextTrack(true);
    }
}

// Automatic metadata updater when is_new == 1
function checkAndUpdateMetadata(activeCard) {
    if (!activeCard || !ytPlayer) return;
    const isNew = activeCard.getAttribute('data-is-new');
    const dbId = activeCard.getAttribute('data-id');

    if (isNew === '1' && dbId && typeof ytPlayer.getVideoData === 'function') {
        try {
            const data = ytPlayer.getVideoData();
            const duration = Math.round(ytPlayer.getDuration ? ytPlayer.getDuration() : 0);

            if (data && data.title) {
                const title = data.title;
                const artist = data.author || 'YouTube';

                fetch(mediaApi(`/${dbId}/update_metadata`), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        title: title,
                        artist: artist,
                        duration: duration
                    })
                })
                .then(r => r.json())
                .then(res => {
                    if (res && res.success) {
                        if (activeCard.getAttribute('data-id') === dbId) {
                            activeCard.setAttribute('data-is-new', '0');
                            document.getElementById('overlayTitle').textContent = title;
                            document.getElementById('overlayArtist').textContent = artist;
                            renderInlineValue(document.getElementById('titleEdit'), title);
                            renderInlineValue(document.getElementById('artistEdit'), artist);
                        }

                        const curItem = playlistItems.find(item => item.getAttribute('data-id') === dbId);
                        if (curItem) {
                            curItem.setAttribute('data-is-new', '0');
                            curItem.setAttribute('data-title', title);
                            curItem.setAttribute('data-artist', artist);
                            const tEl = curItem.querySelector('.item-title');
                            const aEl = curItem.querySelector('.item-artist');
                            if (tEl) tEl.textContent = title;
                            if (aEl) aEl.textContent = artist;
                        }
                    }
                })
                .catch(err => console.warn("[Metadata] Update fetch error:", err));
            }
        } catch (e) {
            console.warn("[Metadata] Error reading video data:", e);
        }
    }
}

// YouTube error handler (detects deleted/unavailable videos)
function onPlayerError(event) {
    if (tvMode) return;
    console.warn(`[Player] Video unavailable (error code ${event.data}). Skipping to next track.`);
    setTimeout(() => {
        if (!tvMode) playNextTrack(true);
    }, 10000);
}

// Load a specific track by playlist index (controls=0 prevents native YouTube scrubber)
function loadTrackByIndex(index, autoPlay = true, syncOnly = false) {
    playlistItems = Array.from(document.querySelectorAll('.playlist-item'));
    if (!playlistItems.length || index < 0 || index >= playlistItems.length) return;
    const targetItem = playlistItems[index];
    if (tvMode && !syncOnly) {
        if (autoPlay) sendTvCommand('load', { media_id: Number(targetItem.dataset.id), database: MEDIA_DATABASE, queue: tvQueue() });
        return;
    }
    currentTrackIndex = index;

    const vidId = targetItem.getAttribute('data-video-id');
    const mediaUrl = targetItem.getAttribute('data-url');
    const dbId = targetItem.getAttribute('data-id');
    const title = targetItem.getAttribute('data-title');
    const artist = targetItem.getAttribute('data-artist');
    const thumb = targetItem.getAttribute('data-thumb');
    const playlist = targetItem.getAttribute('data-playlist') || 'none';
    const isNew = targetItem.getAttribute('data-is-new') || '0';
    const tags = targetItem.getAttribute('data-tags') || '';

    // Update Player & Overlays
    const activeCard = document.getElementById('activeVideoCard');
    if (activeCard) {
        activeCard.setAttribute('data-video-id', vidId);
        activeCard.setAttribute('data-id', dbId);
        activeCard.setAttribute('data-is-new', isNew);
        activeCard.setAttribute('data-url', mediaUrl || '');
    }

    const oTitle = document.getElementById('overlayTitle');
    const oArtist = document.getElementById('overlayArtist');

    if (oTitle) oTitle.textContent = title;
    if (oArtist) oArtist.textContent = artist;
    renderInlineValue(document.getElementById('titleEdit'), title || '');
    renderInlineValue(document.getElementById('artistEdit'), artist || '');
    renderInlineValue(document.getElementById('playlistEdit'), playlist);
    renderInlineValue(document.getElementById('categoryEdit'), targetItem.getAttribute('data-category') || '');

    const bgThumb = document.getElementById('audioBgThumb');
    const coverImg = document.getElementById('audioCoverImg');
    if (bgThumb) bgThumb.style.backgroundImage = `url('${thumb}')`;
    if (coverImg) coverImg.src = thumb;

    renderActiveTags(dbId, tags);

    // Highlight active in playlist sidebar
    playlistItems.forEach(el => el.classList.remove('active'));
    targetItem.classList.add('active');

    parseChaptersFromItem(targetItem);

    if (tvMode) return;
    if (autoPlay) {
        localStorage.setItem('mm_continuous_play', 'true');
    }

    if (MEDIA_SOURCE === 'local') {
        const localPlayer = document.getElementById('main-local-player');
        if (!localPlayer || !mediaUrl) return;
        localPlayer.src = mediaUrl;
        localPlayer.load();
        if (autoPlay) localPlayer.play().catch(error => console.warn('[Player] Playback could not start:', error));
        else localPlayer.pause();
        return;
    }

    // Try YouTube Player API first
    if (ytPlayer && typeof ytPlayer.loadVideoById === 'function') {
        const isAudioOnly = document.getElementById('audioOnlyToggle')?.checked;
        ytPlayer.loadVideoById(vidId);
        if (isAudioOnly && typeof ytPlayer.setPlaybackQuality === 'function') {
            ytPlayer.setPlaybackQuality('small');
        }
        if (!autoPlay && typeof ytPlayer.pauseVideo === 'function') {
            ytPlayer.pauseVideo();
        }
    } else {
        // Direct Iframe Fallback
        const iframe = document.getElementById('main-yt-player');
        if (iframe) {
            const autoplayParam = autoPlay ? '&autoplay=1' : '';
            iframe.src = `https://www.youtube.com/embed/${vidId}?enablejsapi=1&controls=1&fs=1&rel=0&modestbranding=1&playsinline=1${autoplayParam}`;
        }
    }
}

// Play Next Track with automatic Cross-Page Navigation
function playNextTrack(autoPlay = true) {
    playlistItems = Array.from(document.querySelectorAll('.playlist-item'));
    if (currentTrackIndex + 1 < playlistItems.length) {
        loadTrackByIndex(currentTrackIndex + 1, autoPlay);
    } else {
        const container = document.getElementById('appContainer');
        const curPage = parseInt(container?.getAttribute('data-page') || '1', 10);
        const totalPages = parseInt(container?.getAttribute('data-total-pages') || '1', 10);
        const playlist = container?.getAttribute('data-playlist') || '';

        let nextPage = curPage + 1;
        if (nextPage > totalPages) {
            nextPage = 1;
        }

        if (autoPlay) {
            localStorage.setItem('mm_continuous_play', 'true');
        }

        const url = new URL(window.location.href);
        url.searchParams.set('page', nextPage.toString());
        if (playlist) {
            url.searchParams.set('playlist', playlist);
        }
        window.location.href = url.toString();
    }
}

// Play Previous Track with Cross-Page Navigation
function playPrevTrack(autoPlay = true) {
    playlistItems = Array.from(document.querySelectorAll('.playlist-item'));
    if (currentTrackIndex - 1 >= 0) {
        loadTrackByIndex(currentTrackIndex - 1, autoPlay);
    } else {
        const container = document.getElementById('appContainer');
        const curPage = parseInt(container?.getAttribute('data-page') || '1', 10);
        const playlist = container?.getAttribute('data-playlist') || '';

        if (curPage > 1) {
            if (autoPlay) localStorage.setItem('mm_continuous_play', 'true');
            const url = new URL(window.location.href);
            url.searchParams.set('page', (curPage - 1).toString());
            if (playlist) url.searchParams.set('playlist', playlist);
            window.location.href = url.toString();
        }
    }
}

function seekRelative(seconds) {
    if (tvMode) {
        if (!tvState?.media_id || tvState.database_name !== MEDIA_DATABASE) return;
        const duration = Number(tvState.duration) || Infinity;
        sendTvCommand('seek', { position: Math.max(0, Math.min(duration, Number(tvState.position || 0) + seconds)) });
        return;
    }
    if (MEDIA_SOURCE === 'local') {
        const localPlayer = document.getElementById('main-local-player');
        if (!localPlayer || !Number.isFinite(localPlayer.duration)) return;
        localPlayer.currentTime = Math.max(0, Math.min(localPlayer.duration, localPlayer.currentTime + seconds));
        return;
    }
    if (ytPlayer && typeof ytPlayer.getCurrentTime === 'function') {
        const current = ytPlayer.getCurrentTime();
        const duration = ytPlayer.getDuration ? ytPlayer.getDuration() : 0;
        const target = Math.max(0, Math.min(duration, current + seconds));
        ytPlayer.seekTo(target, true);
    } else {
        const iframe = document.getElementById('main-yt-player');
        if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage(JSON.stringify({
                event: 'command',
                func: 'seekTo',
                args: [0, true]
            }), '*');
        }
    }
}

function jumpChapter(direction) {
    if (tvMode) {
        if (!tvState?.media_id || tvState.database_name !== MEDIA_DATABASE) return;
        const current = Number(tvState.position) || 0;
        const chapters = parseChapterTimestamps(tvState.chapter);
        const target = direction === 'next' ? chapters.find(seconds => seconds > current + 1)
            : chapters.filter(seconds => seconds < current - 2).at(-1);
        if (target !== undefined) sendTvCommand('seek', { position: target });
        else if (!chapters.length) seekRelative(direction === 'next' ? 30 : -30);
        else if (direction !== 'next') sendTvCommand('seek', { position: 0 });
        return;
    }
    const localPlayer = MEDIA_SOURCE === 'local' ? document.getElementById('main-local-player') : null;
    if (!localPlayer && (!ytPlayer || typeof ytPlayer.getCurrentTime !== 'function')) return;
    const current = localPlayer ? localPlayer.currentTime : ytPlayer.getCurrentTime();
    const seek = seconds => {
        if (localPlayer) localPlayer.currentTime = seconds;
        else ytPlayer.seekTo(seconds, true);
    };

    if (activeChapters && activeChapters.length > 0) {
        if (direction === 'next') {
            const nextCh = activeChapters.find(seconds => seconds > current + 1);
            if (nextCh !== undefined) seek(nextCh);
        } else {
            const prevChs = activeChapters.filter(seconds => seconds < current - 2);
            if (prevChs.length > 0) {
                const prevCh = prevChs[prevChs.length - 1];
                seek(prevCh);
            } else {
                seek(0);
            }
        }
    } else {
        seekRelative(direction === 'next' ? 30 : -30);
    }
}

// Fullscreen Toggle on the Video Player
function toggleFullscreen() {
    const container = document.getElementById('activeVideoCard');
    if (!container) return;

    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        if (container.requestFullscreen) {
            container.requestFullscreen();
        } else if (container.webkitRequestFullscreen) {
            container.webkitRequestFullscreen();
        }
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        }
    }
}

function renderActiveTags(videoId, tagString) {
    const container = document.getElementById('activeTagList');
    if (!container) return;
    container.innerHTML = '';
    const tags = tagString ? tagString.split(',').map(s => s.trim()).filter(Boolean) : [];
    tags.forEach(tag => {
        container.appendChild(makeTagBadge(tag, t => removeTagFromVideo(videoId, t)));
    });
}

// In-Place Tag Addition (Zero Reload)
function addTagToVideo(videoId, tag) {
    if (!tag) return;
    fetch(mediaApi(`/${videoId}/tag`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: tag })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            const container = document.getElementById('activeTagList');
            if (container && !container.querySelector(`[data-tag="${CSS.escape(tag)}"]`)) {
                container.appendChild(makeTagBadge(tag, t => removeTagFromVideo(videoId, t)));
            }

            const allItems = Array.from(document.querySelectorAll('.playlist-item'));
            const curItem = allItems[currentTrackIndex];
            if (curItem) {
                const existing = curItem.getAttribute('data-tags') || '';
                const tagArr = existing.split(',').map(s => s.trim()).filter(Boolean);
                if (!tagArr.includes(tag)) {
                    tagArr.push(tag);
                    curItem.setAttribute('data-tags', tagArr.join(','));
                    
                    let tagsDiv = curItem.querySelector('.item-tags');
                    if (!tagsDiv) {
                        tagsDiv = document.createElement('div');
                        tagsDiv.className = 'item-tags';
                        curItem.querySelector('.item-info')?.appendChild(tagsDiv);
                    }
                    const mini = document.createElement('span');
                    mini.className = 'mini-tag';
                    mini.textContent = tag;
                    tagsDiv.appendChild(mini);
                }
            }
        }
    })
    .catch(err => console.warn("[Tag] Error adding tag:", err));
}

// In-Place Tag Removal (Zero Reload)
function removeTagFromVideo(videoId, tag) {
    fetch(mediaApi(`/${videoId}/tag`), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: tag })
    })
    .then(r => r.json())
    .then(data => {
        if (data.success) {
            const badge = document.querySelector(`#activeTagList [data-tag="${CSS.escape(tag)}"]`);
            if (badge) badge.remove();

            const allItems = Array.from(document.querySelectorAll('.playlist-item'));
            const curItem = allItems[currentTrackIndex];
            if (curItem) {
                const existing = curItem.getAttribute('data-tags') || '';
                const tagArr = existing.split(',').map(s => s.trim()).filter(t => t !== tag);
                curItem.setAttribute('data-tags', tagArr.join(','));

                const miniTags = curItem.querySelectorAll('.item-tags .mini-tag');
                miniTags.forEach(m => {
                    if (m.textContent.trim() === tag) m.remove();
                });
            }
        }
    })
    .catch(err => console.warn("[Tag] Error removing tag:", err));
}

// Persist an inline playlist / category edit (editor itself lives in mm_common.js)
function commitInlineEdit(el, value, previous) {
    const field = el.dataset.field;
    const dbId = document.getElementById('activeVideoCard')?.getAttribute('data-id');
    if (!dbId) return renderInlineValue(el, previous);

    renderInlineValue(el, value);
    const metadataField = field === 'title' || field === 'artist';
    fetch(mediaApi(`/${dbId}/${metadataField ? 'update_metadata' : field}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: value, ...(field === 'artist' && !value ? { clear_artist: true } : {}) })
    })
    .then(r => r.json())
    .then(data => {
        if (!data.success) throw new Error(data.error || `Failed to update ${field}.`);
        const item = playlistItems.find(entry => entry.getAttribute('data-id') === dbId);
        if (item) {
            item.setAttribute(`data-${field}`, value);
            if (metadataField) {
                item.dataset.isNew = '0';
                const text = item.querySelector(field === 'title' ? '.item-title' : '.item-artist');
                if (text) text.textContent = value;
                if (document.getElementById('activeVideoCard')?.getAttribute('data-id') === dbId) {
                    document.getElementById(field === 'title' ? 'overlayTitle' : 'overlayArtist').textContent = value;
                    document.getElementById('activeVideoCard').dataset.isNew = '0';
                }
            }
        }
        addInlineOption(field, value);
    })
    .catch(err => {
        console.warn(`[${field}] update error:`, err);
        if (document.getElementById('activeVideoCard')?.getAttribute('data-id') === dbId) renderInlineValue(el, previous);
        alert(err.message || `Failed to update ${field}.`);
    });
}

// Trigger browser cast
function triggerCastFlow() {
    if (MEDIA_SOURCE === 'local') return;
    console.log("[Cast] Triggering Cast flow...");
    if (window.cast && cast.framework && cast.framework.CastContext) {
        try {
            const ctx = cast.framework.CastContext.getInstance();
            ctx.requestSession()
                .then(() => console.log("[Cast] Active Cast session started."))
                .catch(err => {
                    console.log("[Cast] Cast session prompt closed or not ready:", err);
                    showBrowserCastHelp();
                });
            return;
        } catch (e) {
            console.warn("[Cast] SDK trigger error:", e);
        }
    }

    const launcher = document.getElementById('castbutton');
    if (launcher && typeof launcher.click === 'function') {
        launcher.click();
    } else {
        showBrowserCastHelp();
    }
}

function showBrowserCastHelp() {
    alert("📺 How to Cast to your TV in Chrome/Edge:\n\n1. Right-click anywhere on this page.\n2. Click 'Cast...' from the menu.\n3. Under 'Sources', choose 'Cast tab' and click your TV!");
}

function togglePlay() {
    if (tvMode) {
        if (tvState?.media_id && tvState.database_name === MEDIA_DATABASE) sendTvCommand(tvState.paused ? 'play' : 'pause');
        return;
    }
    if (MEDIA_SOURCE === 'local') {
        const localPlayer = document.getElementById('main-local-player');
        if (!localPlayer) return;
        if (localPlayer.paused) {
            localStorage.setItem('mm_continuous_play', 'true');
            localPlayer.play().catch(error => console.warn('[Player] Playback could not start:', error));
        } else {
            localStorage.removeItem('mm_continuous_play');
            localPlayer.pause();
        }
        return;
    }
    if (ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
        const state = ytPlayer.getPlayerState();
        const isAudioOnly = document.getElementById('audioOnlyToggle')?.checked;
        if (state === YT.PlayerState.PLAYING) {
            localStorage.removeItem('mm_continuous_play');
            ytPlayer.pauseVideo();
        } else {
            localStorage.setItem('mm_continuous_play', 'true');
            if (isAudioOnly && typeof ytPlayer.setPlaybackQuality === 'function') {
                ytPlayer.setPlaybackQuality('small');
            }
            ytPlayer.playVideo();
        }
    } else {
        const iframe = document.getElementById('main-yt-player');
        if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage('{"event":"command","func":"playVideo","args":""}', '*');
            localStorage.setItem('mm_continuous_play', 'true');
        }
    }
}

function tvQueue() {
    const params = new URLSearchParams(window.location.search);
    return {
        playlist: document.getElementById('playlistFilterSelect')?.value || '',
        category: document.getElementById('categoryFilterSelect')?.value || '',
        artist: document.getElementById('artistFilterSelect')?.value || '',
        tags: (params.get('tags') || '').split(',').filter(Boolean)
    };
}

function sendTvCommand(action, data = {}) {
    if (!tvSocket?.connected) {
        document.getElementById('playbackStatus').textContent = 'TV connection unavailable.';
        return false;
    }
    if (action === 'load') {
        tvPlaybackMessage = '';
        document.getElementById('playbackStatus').textContent = 'Requesting TV playback...';
    }
    tvSocket.emit('media_control', { action, ...data, x_token: tvAccessToken });
    return true;
}

function formatPlaybackTime(value) {
    const seconds = Math.max(0, Math.floor(Number(value) || 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return `${hours ? `${hours}:` : ''}${hours ? String(minutes).padStart(2, '0') : minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderTvState() {
    const status = document.getElementById('playbackStatus');
    if (!tvMode) return;
    const seek = document.getElementById('tvSeek');
    const seekTime = document.getElementById('tvSeekTime');
    const duration = Math.max(0, Number(tvState?.duration) || 0);
    if (seek) {
        seek.disabled = !tvSocket?.connected || !tvState?.media_id || tvState.database_name !== MEDIA_DATABASE || duration <= 0;
        seek.max = String(Math.max(duration, 1));
        if (!tvSeekDragging) {
            seek.value = String(Math.min(Number(tvState?.position) || 0, duration));
            seekTime.textContent = `${formatPlaybackTime(seek.value)} / ${formatPlaybackTime(duration)}`;
        }
    }
    if (!tvSocket?.connected) {
        status.textContent = 'TV connection unavailable.';
        return;
    }
    if (!tvState?.media_id) {
        status.textContent = tvPlaybackMessage || 'TV: Waiting for media selection';
        return;
    }
    const message = tvPlaybackMessage || (tvAwaitingRevision === tvState.revision ? 'Waiting for TV playback...' : '');
    status.textContent = `TV: ${tvState.title || 'Untitled'} | ${formatPlaybackTime(tvState.position)} / ${formatPlaybackTime(tvState.duration)}${tvState.paused ? ' | Paused' : ''}${message ? ` | ${message}` : ''}`;
    setPlaybackButtonState(!tvState.paused);
}

async function getTvAccess() {
    if (!['x', 'mov'].includes(MEDIA_DATABASE)) return;
    const response = await fetch('/mm/api/remote/database', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ database: MEDIA_DATABASE })
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || 'Could not access this database.');
    tvAccessToken = result.access_token;
}

let tvSeekDragging = false;

function setupTvPlayback() {
    const modeButton = document.getElementById('tvModeBtn');
    const status = document.getElementById('playbackStatus');
    const setModeButton = () => {
        modeButton.setAttribute('aria-pressed', String(tvMode));
        modeButton.title = tvMode ? 'Switch to local playback' : 'Switch to TV playback';
        modeButton.setAttribute('aria-label', modeButton.title);
        const seekBar = document.getElementById('tvSeekBar');
        if (seekBar) seekBar.hidden = !tvMode;
    };
    setModeButton();
    const seek = document.getElementById('tvSeek');
    seek?.addEventListener('input', () => {
        tvSeekDragging = true;
        document.getElementById('tvSeekTime').textContent = `${formatPlaybackTime(seek.value)} / ${formatPlaybackTime(seek.max)}`;
    });
    seek?.addEventListener('change', () => {
        tvSeekDragging = false;
        if (!seek.disabled && sendTvCommand('seek', { position: Number(seek.value) })) tvState.position = Number(seek.value);
        renderTvState();
    });
    if (typeof io === 'function') {
        tvSocket = io();
        tvSocket.on('connect', () => { tvSocket.emit('media_join'); if (tvMode) renderTvState(); });
        tvSocket.on('disconnect', () => { if (tvMode) renderTvState(); });
        tvSocket.on('media_error', result => {
            pendingTvTransfer = null;
            tvAwaitingRevision = null;
            window.clearTimeout(tvConfirmationTimer);
            tvPlaybackMessage = result.error || 'TV playback error.';
            if (tvMode) renderTvState();
            else status.textContent = tvPlaybackMessage;
        });
        tvSocket.on('media_playback_error', result => {
            if (!tvMode || result.revision !== tvState?.revision) return;
            tvAwaitingRevision = null;
            window.clearTimeout(tvConfirmationTimer);
            tvPlaybackMessage = result.error || 'TV playback failed.';
            renderTvState();
        });
        tvSocket.on('media_state', payload => {
            tvState = payload.state || payload;
            if (!tvMode) return;
            if (payload.command === 'load') {
                tvPlaybackMessage = '';
                tvAwaitingRevision = tvState.revision;
                window.clearTimeout(tvConfirmationTimer);
                tvConfirmationTimer = window.setTimeout(() => {
                    if (!tvMode || tvAwaitingRevision !== tvState?.revision) return;
                    tvPlaybackMessage = 'TV has not confirmed playback.';
                    renderTvState();
                }, 15000);
            } else if (payload.command === 'pause') {
                tvAwaitingRevision = null;
                window.clearTimeout(tvConfirmationTimer);
            }
            if (pendingTvTransfer && payload.command === 'load' && tvState.database_name === MEDIA_DATABASE
                && tvState.media_id === pendingTvTransfer.mediaId) pendingTvTransfer.revision = tvState.revision;
            if (tvState.database_name === MEDIA_DATABASE) {
                const index = playlistItems.findIndex(item => Number(item.dataset.id) === tvState.media_id);
                if (index >= 0 && index !== currentTrackIndex) loadTrackByIndex(index, false, true);
            }
            renderTvState();
        });
        tvSocket.on('media_progress', progress => {
            if (!tvState || progress.revision !== tvState.revision) return;
            Object.assign(tvState, progress);
            if (progress.playing && tvAwaitingRevision === progress.revision) {
                tvAwaitingRevision = null;
                tvPlaybackMessage = '';
                window.clearTimeout(tvConfirmationTimer);
            }
            if (tvMode && pendingTvTransfer?.revision === progress.revision) {
                const transfer = pendingTvTransfer;
                pendingTvTransfer = null;
                if (transfer.position > 0) sendTvCommand('seek', { position: transfer.position });
                if (transfer.paused) sendTvCommand('pause');
            }
            renderTvState();
        });
    }
    if (tvMode) getTvAccess().catch(error => { status.textContent = error.message; });

    document.getElementById('startTvBtn').addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        status.textContent = 'Starting TV...';
        try {
            const response = await fetch('/mm/api/remote/tv/start', { method: 'POST' });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || 'TV command failed.');
            status.textContent = 'TV wake command sent.';
        } catch (error) {
            status.textContent = error.message || 'TV connection failed.';
        } finally {
            button.disabled = false;
        }
    });

    modeButton.addEventListener('click', async () => {
        modeButton.disabled = true;
        try {
            if (!tvMode) {
                if (!tvSocket?.connected) throw new Error('TV connection unavailable.');
                await getTvAccess();
                const item = playlistItems[currentTrackIndex];
                if (!item) return;
                const localPlayer = document.getElementById('main-local-player');
                const position = localPlayer ? localPlayer.currentTime : ytPlayer?.getCurrentTime?.() || 0;
                const paused = localPlayer ? localPlayer.paused : ytPlayer?.getPlayerState?.() !== window.YT?.PlayerState?.PLAYING;
                localPlayer?.pause();
                ytPlayer?.pauseVideo?.();
                tvMode = true;
                document.body.classList.add('tv-mode');
                sessionStorage.setItem('mm_player_tv_mode', 'true');
                const mediaId = Number(item.dataset.id);
                if (tvState?.database_name !== MEDIA_DATABASE || tvState.media_id !== mediaId) {
                    pendingTvTransfer = { mediaId, position, paused, revision: null };
                    sendTvCommand('load', { database: MEDIA_DATABASE, media_id: mediaId, queue: tvQueue() });
                }
                renderTvState();
            } else {
                const state = tvState;
                const item = playlistItems[currentTrackIndex];
                const sameItem = state?.database_name === MEDIA_DATABASE && state.media_id === Number(item?.dataset.id);
                if (sameItem && !state.paused) sendTvCommand('pause');
                pendingTvTransfer = null;
                tvMode = false;
                tvAwaitingRevision = null;
                tvPlaybackMessage = '';
                window.clearTimeout(tvConfirmationTimer);
                document.body.classList.remove('tv-mode');
                sessionStorage.setItem('mm_player_tv_mode', 'false');
                status.textContent = '';
                if (sameItem && item) {
                    const position = Number(state.position) || 0;
                    const localPlayer = document.getElementById('main-local-player');
                    if (localPlayer) {
                        localPlayer.addEventListener('loadedmetadata', () => {
                            localPlayer.currentTime = Math.min(position, Number.isFinite(localPlayer.duration) ? localPlayer.duration : position);
                            if (!state.paused) localPlayer.play().catch(error => console.warn('[Player]', error));
                        }, { once: true });
                        loadTrackByIndex(currentTrackIndex, false);
                    } else if (ytPlayer?.loadVideoById && ytPlayer?.cueVideoById) {
                        const video = { videoId: item.dataset.videoId, startSeconds: position };
                        if (state.paused) ytPlayer.cueVideoById(video);
                        else ytPlayer.loadVideoById(video);
                    }
                }
            }
            setModeButton();
        } catch (error) {
            status.textContent = error.message || 'Could not switch playback.';
        } finally {
            modeButton.disabled = false;
        }
    });
}

async function addCurrentChapter() {
    const item = playlistItems[currentTrackIndex];
    const button = document.getElementById('addCurrentChapterBtn');
    const status = document.getElementById('playbackStatus');
    if (!item || button.disabled) return;
    const mediaId = Number(item.dataset.id);
    button.disabled = true;
    try {
        let result;
        if (tvMode) {
            if (tvState?.database_name !== MEDIA_DATABASE || tvState.media_id !== mediaId) throw new Error('Select the playing TV video first.');
            const response = await fetch('/mm/api/remote/chapter', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ database: MEDIA_DATABASE, media_id: mediaId, position: Number(tvState.position) || 0 })
            });
            result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || 'Could not add chapter.');
        } else {
            const localPlayer = document.getElementById('main-local-player');
            const position = Math.floor(localPlayer ? localPlayer.currentTime : ytPlayer?.getCurrentTime?.() || 0);
            const lookup = await fetch(mediaApi(`/${mediaId}/chapters`), { method: 'POST' });
            const existing = await lookup.json();
            if (!lookup.ok || !existing.success) throw new Error(existing.error || 'Could not read chapters.');
            const chapters = parseChapterTimestamps(existing.chapter);
            const nearby = chapters.find(value => Math.abs(value - position) <= 5);
            if (nearby !== undefined) result = { added: false, nearby, chapter: existing.chapter };
            else {
                const chapter = formatChapterTimestamps([...chapters, position].join(' '));
                const response = await fetch(mediaApi(`/${mediaId}/chapters`), {
                    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chapter })
                });
                result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Could not add chapter.');
                result.added = true;
                result.position = position;
            }
        }
        item.dataset.chapters = result.chapter || '';
        item.dataset.chapterChecked = '1';
        if (playlistItems[currentTrackIndex] === item) {
            activeChapters = parseChapterTimestamps(result.chapter);
            document.getElementById('youtubeChapterInput').value = result.chapter || '';
        }
        status.textContent = result.added ? `Chapter added at ${formatPlaybackTime(result.position)}.`
            : `Chapter already exists at ${formatPlaybackTime(result.nearby)}.`;
    } catch (error) {
        status.textContent = error.message || 'Could not add chapter.';
    } finally {
        button.disabled = false;
    }
}

// Comprehensive Control Bar Binding
function setupControls() {
    playlistItems = Array.from(document.querySelectorAll('.playlist-item'));
    setupChapterEditorToggle(document.getElementById('youtubeChapterToggle'), document.getElementById('youtubeChapterForm'));

    const localPlayer = document.getElementById('main-local-player');
    if (localPlayer) {
        const saveLocalDuration = () => {
            const duration = Math.round(localPlayer.duration || 0);
            const item = playlistItems[currentTrackIndex];
            if (!duration || !item || Number(item.dataset.duration) === duration) return;
            item.dataset.duration = String(duration);
            const dbId = item.getAttribute('data-id');
            fetch(mediaApi(`/${dbId}/update_metadata`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ duration })
            }).catch(error => console.warn('[Metadata] Local duration save failed:', error));
        };
        localPlayer.addEventListener('play', () => {
            localStorage.setItem('mm_continuous_play', 'true');
            setPlaybackButtonState(true);
        });
        localPlayer.addEventListener('pause', () => { if (!tvMode) setPlaybackButtonState(false); });
        localPlayer.addEventListener('ended', () => { if (!tvMode) playNextTrack(true); });
        localPlayer.addEventListener('loadedmetadata', saveLocalDuration);
        if (localPlayer.readyState >= 1) saveLocalDuration();
        if (!tvMode && localStorage.getItem('mm_continuous_play') === 'true') {
            localPlayer.play().catch(error => console.warn('[Player] Autoplay was blocked:', error));
        }
    }

    document.getElementById('youtubeChapterForm')?.addEventListener('submit', async event => {
        event.preventDefault();
        const item = playlistItems[currentTrackIndex];
        const chapterInput = document.getElementById('youtubeChapterInput');
        const status = document.getElementById('youtubeChapterStatus');
        const saveButton = document.getElementById('youtubeChapterSave');
        const dbId = item?.getAttribute('data-id');
        if (!dbId || !chapterInput) return;

        const chapter = formatChapterTimestamps(chapterInput.value);
        saveButton.disabled = true;
        status.textContent = 'Saving';
        try {
            const response = await fetch(mediaApi(`/${dbId}/chapters`), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chapter })
            });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.error || 'Could not save chapters');
            item.setAttribute('data-chapters', chapter);
            item.dataset.chapterChecked = '1';
            chapterInput.value = chapter;
            activeChapters = parseChapterTimestamps(chapter);
            status.textContent = 'Saved';
        } catch (error) {
            status.textContent = 'Not saved';
            console.warn('[Chapters] save error:', error);
        } finally {
            saveButton.disabled = false;
        }
    });

    // 1. Play / Pause
    document.getElementById('mainPlayBtn')?.addEventListener('click', togglePlay);
    document.getElementById('addCurrentChapterBtn')?.addEventListener('click', addCurrentChapter);

    // 2. Track Navigation buttons
    document.getElementById('prevTrackBtn')?.addEventListener('click', () => playPrevTrack(true));
    document.getElementById('nextTrackBtn')?.addEventListener('click', () => playNextTrack(true));

    // 3. 10s & 1min Seeking
    document.getElementById('rev10sBtn')?.addEventListener('click', () => seekRelative(-10));
    document.getElementById('fwd10sBtn')?.addEventListener('click', () => seekRelative(10));
    document.getElementById('rev1mBtn')?.addEventListener('click', () => seekRelative(-60));
    document.getElementById('fwd1mBtn')?.addEventListener('click', () => seekRelative(60));

    // 4. Chapter Navigation
    document.getElementById('prevChapterBtn')?.addEventListener('click', () => jumpChapter('prev'));
    document.getElementById('nextChapterBtn')?.addEventListener('click', () => jumpChapter('next'));

    // 5. Dynamic Playlist Item Clicks via Event Delegation
    const playlistContainer = document.getElementById('playlistList');
    if (playlistContainer) {
        playlistContainer.addEventListener('click', (e) => {
            if (e.target.closest('.item-action-btn')) return;
            const clickedCard = e.target.closest('.playlist-item');
            if (!clickedCard) return;
            e.preventDefault();

            const allItems = Array.from(document.querySelectorAll('.playlist-item'));
            const idx = allItems.indexOf(clickedCard);
            if (idx !== -1) {
                console.log(`[Playlist] Dynamically selected live track index ${idx}`);
                loadTrackByIndex(idx, true);
            }
        });
    }

    // 9. Tag addition: Enter / '+' adds typed text, picking from the dropdown adds immediately
    setupTagInput(
        document.getElementById('inlineTagInput'),
        document.getElementById('addInlineTagBtn'),
        document.getElementById('playlistTagsDatalist'),
        (tag) => {
            const videoId = document.getElementById('activeVideoCard')?.getAttribute('data-id');
            if (videoId) addTagToVideo(videoId, tag);
        }
    );

    // 10. Inline playlist / category editors
    document.querySelectorAll('.inline-edit').forEach(el => setupInlineEdit(el, commitInlineEdit));


    // 12. Keyboard Shortcuts Guide Modal
    const shortcutsModal = document.getElementById('shortcutsModal');
    const shortcutsBtn = document.getElementById('shortcutsHelpBtn');
    const closeShortcutsBtn = document.getElementById('closeShortcutsBtn');
    const gotItShortcutsBtn = document.getElementById('gotItShortcutsBtn');

    function openShortcutsModal() {
        if (shortcutsModal) shortcutsModal.style.display = 'flex';
    }
    function closeShortcutsModal() {
        if (shortcutsModal) shortcutsModal.style.display = 'none';
    }

    if (shortcutsBtn) shortcutsBtn.addEventListener('click', openShortcutsModal);
    if (closeShortcutsBtn) closeShortcutsBtn.addEventListener('click', closeShortcutsModal);
    if (gotItShortcutsBtn) gotItShortcutsBtn.addEventListener('click', closeShortcutsModal);
}

// Global Event Listeners & Modals on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
    const bgThumb = document.getElementById('audioBgThumb');
    if (bgThumb?.dataset.thumb) bgThumb.style.backgroundImage = `url('${bgThumb.dataset.thumb}')`;
    // the first video is shown without loadTrackByIndex, so load its chapters here
    parseChaptersFromItem(playlistItems[0]);

    // 2. Audio-Only Mode Toggle
    const toggle = document.getElementById('audioOnlyToggle');
    const savedAudio = localStorage.getItem('mm_audio_only_mode') === 'true';

    if (savedAudio && toggle) {
        toggle.checked = true;
        document.body.classList.add('audio-mode');
    }

    if (toggle) {
        toggle.addEventListener('change', (e) => {
            const isAudio = e.target.checked;
            localStorage.setItem('mm_audio_only_mode', isAudio);
            if (tvMode) sendTvCommand('audio_only', { enabled: isAudio });
            if (isAudio) {
                document.body.classList.add('audio-mode');
                if (ytPlayer && typeof ytPlayer.setPlaybackQuality === 'function') {
                    ytPlayer.setPlaybackQuality('small');
                }
            } else {
                document.body.classList.remove('audio-mode');
                if (ytPlayer && typeof ytPlayer.setPlaybackQuality === 'function') {
                    ytPlayer.setPlaybackQuality('default');
                }
            }
        });
    }

    // 4. Playlist (required) and Category (optional) filter dropdowns
    const playlistSelect = document.getElementById('playlistFilterSelect');
    if (playlistSelect) {
        playlistSelect.addEventListener('change', (e) => {
            const selected = e.target.value;
            const url = new URL(window.location.href);
            if (selected) {
                url.searchParams.set('playlist', selected);
            }
            url.searchParams.delete('category');
            url.searchParams.delete('artist');
            url.searchParams.delete('tags');
            url.searchParams.set('page', '1');
            window.location.href = url.toString();
        });
    }

    const categorySelect = document.getElementById('categoryFilterSelect');
    if (categorySelect) {
        categorySelect.addEventListener('change', (e) => {
            const url = new URL(window.location.href);
            if (e.target.value) url.searchParams.set('category', e.target.value);
            else url.searchParams.delete('category');
            url.searchParams.delete('artist');
            url.searchParams.delete('tags');
            url.searchParams.set('page', '1');
            window.location.href = url.toString();
        });
    }

    const artistSelect = document.getElementById('artistFilterSelect');
    if (artistSelect) {
        artistSelect.addEventListener('change', (e) => {
            const url = new URL(window.location.href);
            if (e.target.value) url.searchParams.set('artist', e.target.value);
            else url.searchParams.delete('artist');
            url.searchParams.delete('tags');
            url.searchParams.set('page', '1');
            window.location.href = url.toString();
        });
    }

    const playlistContainer = document.getElementById('playlistList');
    if (playlistContainer) {
        playlistContainer.addEventListener('click', async (event) => {
            const actionButton = event.target.closest('.item-action-btn');
            if (!actionButton) return;
            event.preventDefault();
            event.stopPropagation();
            const card = actionButton.closest('.playlist-item');
            if (!card) return;
            const action = actionButton.dataset.itemAction;

            const container = document.getElementById('appContainer');
            const apiBase = container?.dataset.apiBase;
            const itemId = card.dataset.id;
            if (!apiBase || !itemId) return;
            actionButton.disabled = true;
            try {
                const endpoint = action === 'favorite'
                    ? `${apiBase}/${itemId}/fav`
                    : `${apiBase}/${itemId}/playlist`;
                const response = await fetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(action === 'trash' ? { playlist: 'trash' } : {})
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Could not update this item.');
                if (action === 'favorite') {
                    actionButton.setAttribute('aria-pressed', String(result.fav));
                    actionButton.setAttribute('aria-label', `${result.fav ? 'Unlike' : 'Like'} ${card.dataset.title || 'item'}`);
                    actionButton.title = result.fav ? 'Unlike' : 'Like';
                    const icon = actionButton.querySelector('.item-action-icon');
                    if (icon) icon.textContent = result.fav ? '\u2665' : '\u2661';
                    card.dataset.fav = String(result.fav);
                    let tagList = card.querySelector('.item-tags');
                    const favTag = tagList?.querySelector('[data-tag="fav"]');
                    if (result.fav && !favTag) {
                        if (!tagList) {
                            tagList = document.createElement('div');
                            tagList.className = 'item-tags';
                            card.querySelector('.item-info')?.append(tagList);
                        }
                        const tag = document.createElement('span');
                        tag.className = 'mini-tag';
                        tag.dataset.tag = 'fav';
                        tag.textContent = 'fav';
                        tagList.append(tag);
                    } else if (!result.fav) {
                        favTag?.remove();
                        if (tagList && !tagList.children.length) tagList.remove();
                    }
                    const itemTags = (card.dataset.tags || '').split(',').map(tag => tag.trim()).filter(Boolean);
                    card.dataset.tags = result.fav
                        ? [...new Set([...itemTags, 'fav'])].join(',')
                        : itemTags.filter(tag => tag.toLowerCase() !== 'fav').join(',');
                } else {
                    window.location.reload();
                }
            } catch (error) {
                window.alert(error.message || 'Could not update this item.');
            } finally {
                actionButton.disabled = false;
            }
        });
    }

    // 5. Global Keyboard Shortcuts Listener
    // centre the current page number inside the pagination strip (strip only, not the window)
    const activePill = document.querySelector('.page-num-pill.active');
    const pageTrack = document.getElementById('pageScrollTrack');
    if (activePill && pageTrack) {
        pageTrack.scrollLeft = activePill.offsetLeft - pageTrack.offsetLeft
            - pageTrack.clientWidth / 2 + activePill.offsetWidth / 2;
    }
    document.addEventListener('keydown', (e) => {
        const activeTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
        const isEditing = activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select';

        if (e.key === 'Escape') {
            document.getElementById('shortcutsModal').style.display = 'none';
            document.getElementById('addVideoModal').style.display = 'none';
            document.getElementById('unavailableModal').style.display = 'none';
            if (isEditing) document.activeElement.blur();
            return;
        }

        if (isEditing) return;

        switch (e.key) {
            case ' ':
            case 'k':
            case 'K':
                e.preventDefault();
                togglePlay();
                break;
            case 'f':
            case 'F':
                e.preventDefault();
                toggleFullscreen();
                break;
            case 'n':
            case 'N':
                playNextTrack(true);
                break;
            case 'p':
            case 'P':
                playPrevTrack(true);
                break;
            case 'j':
            case 'J':
            case 'ArrowLeft':
                e.preventDefault();
                seekRelative(-10);
                break;
            case 'l':
            case 'L':
            case 'ArrowRight':
                e.preventDefault();
                seekRelative(10);
                break;
            case '[':
                e.preventDefault();
                seekRelative(-60);
                break;
            case ']':
                e.preventDefault();
                seekRelative(60);
                break;
            case '<':
            case ',':
                jumpChapter('prev');
                break;
            case '>':
            case '.':
                jumpChapter('next');
                break;
            case 'a':
            case 'A':
                const audioTog = document.getElementById('audioOnlyToggle');
                if (audioTog) {
                    audioTog.checked = !audioTog.checked;
                    audioTog.dispatchEvent(new Event('change'));
                }
                break;
            case 'c':
            case 'C':
                triggerCastFlow();
                break;
            case '+':
            case 'v':
            case 'V':
                const addModal = document.getElementById('addVideoModal');
                if (addModal) addModal.style.display = 'flex';
                break;
            case '?':
            case 'h':
            case 'H':
                const sModal = document.getElementById('shortcutsModal');
                if (sModal) sModal.style.display = 'flex';
                break;
        }
    });

    try {
        window.lucide?.createIcons({ attrs: { width: 18, height: 18 } });
    } catch (error) {
        console.warn('[Icons] Could not render Lucide icons:', error);
    }
    const openDownloadButton = document.getElementById('openDownloadBtn');
    if (openDownloadButton) {
        const dialog = document.getElementById('downloadDialog');
        const form = document.getElementById('downloadForm');
        const status = document.getElementById('downloadStatus');
        const cancel = document.getElementById('downloadCancel');
        const audioButton = document.getElementById('downloadAudio');
        const videoButton = document.getElementById('downloadVideo');
        let busy = false;
        let selectedId = null;
        function finishDownload() {
            busy = false;
            audioButton.disabled = false;
            videoButton.disabled = false;
            cancel.textContent = 'Cancel';
            form.removeAttribute('aria-busy');
        }
        openDownloadButton.addEventListener('click', () => {
            if (!busy) {
                const item = playlistItems[currentTrackIndex];
                if (!item) return;
                selectedId = item.dataset.id;
                document.getElementById('downloadSelection').textContent = item.dataset.title || 'Untitled';
                status.textContent = '';
            }
            dialog.showModal();
        });
        cancel.addEventListener('click', () => dialog.close());
        async function pollDownload(jobId) {
            try {
                const response = await fetch(`/mm/api/video/download/${jobId}`);
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Could not read download status.');
                status.textContent = `${result.message}${result.status === 'downloading' ? ` ${result.progress}%` : ''}`;
                if (result.status === 'complete' || result.status === 'failed') {
                    if (result.filename) status.textContent += `\n${result.filename}`;
                    finishDownload();
                } else {
                    window.setTimeout(() => pollDownload(jobId), 2000);
                }
            } catch (error) {
                status.textContent = error.message || 'Download status unavailable.';
                finishDownload();
            }
        }
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const kind = event.submitter?.dataset.kind;
            if (busy || !selectedId || !kind) return;
            busy = true;
            audioButton.disabled = true;
            videoButton.disabled = true;
            cancel.textContent = 'Close';
            form.setAttribute('aria-busy', 'true');
            status.textContent = 'Starting download...';
            try {
                const response = await fetch(`/mm/api/video/${selectedId}/download`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ kind })
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Could not start download.');
                pollDownload(result.job_id);
            } catch (error) {
                status.textContent = error.message || 'Could not start download.';
                finishDownload();
            }
        });
    }

    // 7. Add Video Modal Handlers
    const addModal = document.getElementById('addVideoModal');
    const openAddBtn = document.getElementById('openAddModalBtn');
    const cancelAddBtn = document.getElementById('cancelAddBtn');
    const submitAddBtn = document.getElementById('submitAddBtn');

    if (openAddBtn && addModal) openAddBtn.addEventListener('click', () => addModal.style.display = 'flex');
    if (cancelAddBtn && addModal) cancelAddBtn.addEventListener('click', () => addModal.style.display = 'none');

    if (submitAddBtn) {
        submitAddBtn.addEventListener('click', async () => {
            const urlInput = document.getElementById('newVideoUrlInput');
            const urls = [...new Set(urlInput.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
            const title = document.getElementById('newVideoTitleInput')?.value.trim() || '';
            const playlist = document.getElementById('newVideoPlaylistInput').value.trim();
            const category = document.getElementById('newVideoCategoryInput')?.value.trim() || '';
            const tagsRaw = document.getElementById('newVideoTagsInput').value.trim();
            const tags = tagsRaw ? tagsRaw.split(',').map(s => s.trim()).filter(Boolean) : [];

            const status = document.getElementById('addVideoStatus');
            if (!urls.length || urls.length > 50 || !playlist) {
                status.textContent = !playlist ? 'Playlist is required.' : 'Enter between 1 and 50 entries.';
                return;
            }

            submitAddBtn.textContent = "Saving...";
            submitAddBtn.disabled = true;
            cancelAddBtn.disabled = true;
            const failures = [];
            let saved = 0;
            try {
                for (const [index, url] of urls.entries()) {
                    status.textContent = `Saving ${index + 1} of ${urls.length}...`;
                    try {
                        const response = await fetch(mediaApi('/add'), {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ url, title: urls.length === 1 ? title : '', playlist, category, tags })
                        });
                        const data = await response.json();
                        if (!response.ok || !data.success) throw new Error(data.error || 'Failed to add video.');
                        saved++;
                    } catch (error) {
                        failures.push({ url, error: error.message || 'Server error adding video.' });
                    }
                }
                if (!failures.length) {
                    window.location.reload();
                } else {
                    urlInput.value = failures.map(failure => failure.url).join('\n');
                    status.textContent = `Saved ${saved} of ${urls.length}.\n` + failures.map(failure => `${failure.url}: ${failure.error}`).join('\n');
                }
            } finally {
                submitAddBtn.textContent = "Save Video";
                submitAddBtn.disabled = false;
                cancelAddBtn.disabled = false;
            }
        });
    }

    try {
        setupControls();
        setupTvPlayback();
    } catch (error) {
        console.error('[Player] Could not initialize playback controls:', error);
    }
});