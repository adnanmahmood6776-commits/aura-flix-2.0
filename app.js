// ============================================
// AURA FLIX — STREAMING ENGINE v4.0
// ============================================

const API_KEY       = "bd13d24ec286868fcdd6a0ce531282a2";
const BASE_URL      = "https://api.themoviedb.org/3";
const IMG_URL       = "https://image.tmdb.org/t/p/original";
const IMG_URL_W500  = "https://image.tmdb.org/t/p/w500";
const IMG_URL_W1280 = "https://image.tmdb.org/t/p/w1280";

const CACHE_TTL_MS       = 1000 * 60 * 60;
const LOADER_FADE_MS     = 800;
const SEARCH_DEBOUNCE_MS = 350;
const MAX_CACHE_ENTRIES  = 80;

const LANG_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });

// === DEVICE DETECTION ===
const IS_IOS    = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
const IS_MOBILE = /Mobi|Android/i.test(navigator.userAgent) || IS_IOS;

const DEVICE_TIER = (() => {
    try {
        const cores  = navigator.hardwareConcurrency || 4;
        const mem    = navigator.deviceMemory || 4;
        if (IS_MOBILE && (cores <= 4 || mem <= 2)) return 'LITE';
        if (cores >= 8 && mem >= 8 && !IS_MOBILE)  return 'ELITE';
        return 'STANDARD';
    } catch { return 'STANDARD'; }
})();

console.log(`[AuraFlix] v4.0 | Tier: ${DEVICE_TIER} | iOS: ${IS_IOS} | Mobile: ${IS_MOBILE}`);
document.documentElement.setAttribute('data-tier', DEVICE_TIER);

// === STATE ===
const apiCache   = new Map();
const imageCache = new Set();
let searchController = null;
let searchTimer      = null;
let currentSection   = 'home';
let allData = { trending: [], movies: [], tv: [], action: [], topRated: [], originals: [] };

// Scroll position saved before locking body (iOS scroll-lock fix)
let _savedScrollY = 0;

// ============================================================
// PERFORMANCE UTILITIES
// ============================================================

function debounce(fn, delay) {
    let t;
    return function(...args) { clearTimeout(t); t = setTimeout(() => fn.apply(this, args), delay); };
}

function rafThrottle(fn) {
    let ticking = false;
    return function(...args) {
        if (!ticking) {
            requestAnimationFrame(() => { fn.apply(this, args); ticking = false; });
            ticking = true;
        }
    };
}

// ============================================================
// DOM REFERENCES
// ============================================================

const getEl = id => document.getElementById(id);
const navbar        = getEl('navbar');
const heroBackdrop  = document.querySelector('.hero-backdrop');
const rowsContainer = getEl('rowsContainer');
const masterLoader  = getEl('masterLoader');
const modal         = getEl('detailsModal');
const videoModal    = getEl('videoModal');
const youtubePlayer = getEl('youtubePlayer');
const searchOverlay = getEl('searchOverlay');
const adguardModal  = getEl('adguardModalOverlay');
const hrModal       = getEl('hrModal');

// ============================================================
// BODY SCROLL LOCK — iOS-SAFE
// The classic `overflow:hidden` on body scrolls back to top on iOS.
// `position:fixed` technique preserves scroll position correctly.
// ============================================================

function lockBodyScroll() {
    if (document.body.classList.contains('modal-open')) return; // already locked
    _savedScrollY = window.scrollY;
    document.body.style.top    = `-${_savedScrollY}px`;
    document.body.style.position = 'fixed';
    document.body.style.width  = '100%';
    document.body.classList.add('modal-open');
}

function unlockBodyScroll() {
    // Only unlock when ALL modals are closed
    const anyOpen = modal?.classList.contains('active')
        || videoModal?.classList.contains('active')
        || adguardModal?.classList.contains('active')
        || hrModal?.classList.contains('active')
        || searchOverlay?.classList.contains('active');

    if (anyOpen) return;

    document.body.style.position = '';
    document.body.style.top      = '';
    document.body.style.width    = '';
    document.body.classList.remove('modal-open');
    // Restore exact scroll position — browser resets to 0 when position:fixed removed
    window.scrollTo(0, _savedScrollY);
}

// ============================================================
// CACHE
// ============================================================

function cacheSet(key, val) {
    if (apiCache.size >= MAX_CACHE_ENTRIES)
        apiCache.delete(apiCache.keys().next().value);
    apiCache.set(key, val);
}

// ============================================================
// FETCH
// ============================================================

async function fetchData(url, signal) {
    if (apiCache.has(url)) return apiCache.get(url);

    const sk = `aura_v4_${encodeURIComponent(url).slice(-80)}`;
    try {
        const stored = localStorage.getItem(sk);
        if (stored) {
            const { data, ts } = JSON.parse(stored);
            if (Date.now() - ts < CACHE_TTL_MS) { cacheSet(url, data); return data; }
            localStorage.removeItem(sk);
        }
    } catch { try { localStorage.removeItem(sk); } catch {} }

    try {
        const res = await fetch(url, signal ? { signal } : undefined);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const data = Array.isArray(json.results) ? json.results : json;
        cacheSet(url, data);
        try { localStorage.setItem(sk, JSON.stringify({ data, ts: Date.now() })); } catch {}
        return data;
    } catch (err) {
        if (err.name === 'AbortError') return null;
        console.error('[AuraFlix] Fetch error:', err);
        return [];
    }
}

async function fetchDetails(id, type) {
    const url = `${BASE_URL}/${type}/${id}?api_key=${API_KEY}&language=en-US&append_to_response=credits,videos,spoken_languages,seasons`;
    return fetchData(url);
}

async function fetchRecommendations(id, type) {
    const url = `${BASE_URL}/${type}/${id}/recommendations?api_key=${API_KEY}&language=en-US`;
    return fetchData(url);
}

// ============================================================
// AUDIO SYSTEM — Full click/hover sounds + iOS unlock
// ============================================================

let _audioUnlocked = false;

// Unlock audio context on first user gesture (iOS requirement)
function unlockAudioContext() {
    if (_audioUnlocked) return;
    _audioUnlocked = true;
    ['soundHover', 'soundClick', 'soundModal'].forEach(id => {
        const el = getEl(id);
        if (!el) return;
        const prev = el.volume;
        el.volume = 0;
        el.play().then(() => {
            el.pause();
            el.currentTime = 0;
            el.volume = prev || 0.12;
        }).catch(() => {});
    });
}

function playAudio(id, vol = 0.12) {
    const el = getEl(id);
    if (!el) return;
    try {
        el.currentTime = 0;
        el.volume = DEVICE_TIER === 'LITE' ? vol * 0.5 : vol;
        el.play().catch(() => {});
    } catch {}
}
window.playAudio = playAudio;

// Wire up .sound-click and .sound-hover to audio elements automatically
function initSoundListeners() {
    // Click sounds on all interactive elements
    document.querySelectorAll('.sound-click, button, .movie-card, .slider-btn, .nav-links a, .device-tab').forEach(el => {
        if (el._soundClickBound) return;
        el._soundClickBound = true;
        el.addEventListener('pointerdown', () => {
            unlockAudioContext();
            playAudio('soundClick', 0.1);
        }, { passive: true });
    });

    // Hover sounds — desktop only (no hover on touch devices)
    if (!IS_MOBILE) {
        document.querySelectorAll('.sound-hover, button, .movie-card').forEach(el => {
            if (el._soundHoverBound) return;
            el._soundHoverBound = true;
            el.addEventListener('mouseenter', () => {
                playAudio('soundHover', 0.06);
            }, { passive: true });
        });
    }
}

// ============================================================
// IMAGE PRELOAD
// ============================================================

function preloadImage(src) {
    if (!src) return Promise.resolve(false);
    if (imageCache.has(src)) return Promise.resolve(true);
    return new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
            imageCache.add(src);
            (img.decode ? img.decode() : Promise.resolve())
                .then(() => resolve(true)).catch(() => resolve(true));
        };
        img.onerror = () => resolve(false);
        img.src = src;
    });
}

// ============================================================
// SLIDER UNLOCK — Fixes frozen sliders after modal/video close on iOS
// ============================================================

function unlockAllSliders() {
    requestAnimationFrame(() => {
        document.querySelectorAll('.slider').forEach(slider => {
            // Flush stale touch compositor state
            slider.style.pointerEvents = 'none';
            requestAnimationFrame(() => {
                slider.style.pointerEvents = '';
                // Force new GPU layer to clear visual glitches
                slider.style.transform = 'translateZ(0)';
                requestAnimationFrame(() => { slider.style.transform = ''; });
            });
        });
        document.querySelectorAll('.movie-card').forEach(card => {
            card.style.pointerEvents = '';
        });
    });
}

// ============================================================
// LANGUAGE HELPERS
// ============================================================

function getLangName(code) {
    if (!code) return null;
    try { return LANG_NAMES.of(code); } catch { return code.toUpperCase(); }
}

function buildLangOptions(spokenLanguages, originalLang) {
    const langSelect = getEl('langSelect');
    if (!langSelect) return;
    langSelect.innerHTML = '';

    const langs = [];
    if (Array.isArray(spokenLanguages) && spokenLanguages.length > 0) {
        spokenLanguages.forEach(l => {
            if (l.iso_639_1) langs.push({
                code: l.iso_639_1,
                name: l.english_name || getLangName(l.iso_639_1) || l.iso_639_1
            });
        });
    } else if (originalLang) {
        langs.push({ code: originalLang, name: getLangName(originalLang) || originalLang.toUpperCase() });
    }

    if (langs.length === 0) {
        langSelect.innerHTML = '<option value="">Language N/A</option>';
        return;
    }

    langs.forEach(({ code, name }) => {
        const opt = document.createElement('option');
        opt.value = code; opt.textContent = name;
        langSelect.appendChild(opt);
    });

    if (originalLang) langSelect.value = originalLang;
    if (langs.some(l => l.code === 'en')) langSelect.value = 'en';
}

// ============================================================
// RECOMMENDATIONS
// ============================================================

function renderRecommendations(items, onClickItem) {
    const section   = getEl('recommendedSection');
    const container = getEl('recommendedContainer');
    if (!section || !container) return;

    const filtered = Array.isArray(items) ? items.filter(m => m.poster_path).slice(0, 12) : [];

    if (filtered.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = '';
    container.innerHTML = '';
    const frag = document.createDocumentFragment();

    filtered.forEach(item => {
        const type  = item.media_type || (item.title ? 'movie' : 'tv');
        item._resolvedType = type;
        const title  = item.title || item.name || '';
        const year   = (item.release_date || item.first_air_date || '').split('-')[0] || '';
        const rating = item.vote_average
            ? (Math.round(item.vote_average * 10) / 10).toFixed(1) : '';

        const card = document.createElement('div');
        card.className = 'rec-card';
        card.innerHTML = `
            <div class="rec-poster">
                <img src="${IMG_URL_W500}${item.poster_path}" loading="lazy" decoding="async" alt="${title}">
                <div class="rec-play-icon"><i class="ph-fill ph-play-circle"></i></div>
            </div>
            <div class="rec-info">
                <span class="rec-title">${title}</span>
                <span class="rec-meta">${year}${rating ? ' &nbsp;⭐ ' + rating : ''}</span>
            </div>`;

        card.onclick = () => {
            playAudio('soundClick', 0.1);
            // Scroll modal to top before switching content
            const content = modal?.querySelector('.modal-content');
            if (content) content.scrollTop = 0;
            onClickItem(item);
        };
        frag.appendChild(card);
    });

    container.appendChild(frag);

    // Wire sounds for new rec cards
    setTimeout(initSoundListeners, 0);
}

// ============================================================
// INIT
// ============================================================

async function initApp() {
    const [trending, originals, topRated, action, movies, tv] = await Promise.all([
        fetchData(`${BASE_URL}/trending/all/week?api_key=${API_KEY}&language=en-US`),
        fetchData(`${BASE_URL}/discover/tv?api_key=${API_KEY}&with_networks=213&language=en-US`),
        fetchData(`${BASE_URL}/movie/top_rated?api_key=${API_KEY}&language=en-US`),
        fetchData(`${BASE_URL}/discover/movie?api_key=${API_KEY}&with_genres=28&language=en-US`),
        fetchData(`${BASE_URL}/discover/movie?api_key=${API_KEY}&sort_by=popularity.desc&language=en-US`),
        fetchData(`${BASE_URL}/discover/tv?api_key=${API_KEY}&sort_by=popularity.desc&language=en-US`),
    ]);

    allData = {
        trending:  Array.isArray(trending)  ? trending  : [],
        originals: Array.isArray(originals) ? originals : [],
        topRated:  Array.isArray(topRated)  ? topRated  : [],
        action:    Array.isArray(action)    ? action    : [],
        movies:    Array.isArray(movies)    ? movies    : [],
        tv:        Array.isArray(tv)        ? tv        : [],
    };

    renderSection('home');
    setupGlobalListeners();
    initSoundListeners();
}

// ============================================================
// SECTION RENDERER
// ============================================================

function renderSection(section) {
    currentSection = section;
    rowsContainer.innerHTML = '';

    document.querySelectorAll('.nav-links a').forEach(a => {
        a.classList.toggle('active', a.dataset.section === section);
    });

    switch (section) {
        case 'home':
            setHeroFrom(allData.trending);
            buildRow('Trending Now',     allData.trending,  false, 'trending');
            buildRow('Aura Originals',   allData.originals, true,  'tv');
            buildRow('Top Rated Movies', allData.topRated,  false, 'movie');
            buildRow('Action Thrillers', allData.action,    false, 'movie');
            break;
        case 'movies':
            setHeroFrom(allData.movies);
            buildRow('Popular Movies',   allData.movies,   false, 'movie');
            buildRow('Top Rated',        allData.topRated, false, 'movie');
            buildRow('Action Thrillers', allData.action,   false, 'movie');
            break;
        case 'tv':
            setHeroFrom(allData.tv);
            buildRow('Popular TV Shows', allData.tv,        true, 'tv');
            buildRow('Aura Originals',   allData.originals, true, 'tv');
            break;
        case 'trending':
            setHeroFrom(allData.trending);
            buildRow('Trending This Week', allData.trending, false, 'trending');
            break;
    }

    dismissLoader();
    // Wire sounds on newly created row cards
    setTimeout(initSoundListeners, 100);
}

function setHeroFrom(list) {
    if (!Array.isArray(list) || list.length === 0) return;
    const withBg = list.filter(m => m.backdrop_path);
    const pick   = withBg.length ? withBg[Math.floor(Math.random() * withBg.length)] : list[0];
    updateHero(pick);
}

function dismissLoader() {
    if (!masterLoader || masterLoader.style.display === 'none') return;
    masterLoader.classList.add('fade-out');
    setTimeout(() => {
        masterLoader.style.display = 'none';
        document.body.classList.remove('loading-active');
        // Ensure loading state doesn't leave scroll locked
        if (!document.body.classList.contains('modal-open')) {
            document.body.style.position = '';
            document.body.style.top = '';
            document.body.style.width = '';
        }
    }, LOADER_FADE_MS);
}

// ============================================================
// HERO
// ============================================================

function updateHero(movie) {
    if (!movie) return;
    const heroTitle    = getEl('heroTitle');
    const heroOverview = getEl('heroOverview');
    const heroMeta     = getEl('heroMeta');
    if (!heroTitle || !heroOverview || !heroMeta) return;

    [heroTitle, heroOverview, heroMeta].forEach(el => el.classList.remove('skeleton-text'));

    const title   = movie.title || movie.name || 'Unknown Title';
    const overview= movie.overview || 'No description available.';
    const year    = (movie.release_date || movie.first_air_date || '').split('-')[0] || '—';
    const lang    = getLangName(movie.original_language) || '—';
    const rating  = movie.vote_average != null
        ? (Math.round(movie.vote_average * 10) / 10).toFixed(1) : '—';
    const type    = movie.media_type || (movie.title ? 'movie' : 'tv');
    const badge   = type === 'movie' ? '🎬 Movie' : '📺 Series';

    heroTitle.textContent    = title;
    heroOverview.textContent = overview.slice(0, 220) + (overview.length > 220 ? '…' : '');
    heroMeta.innerHTML = `⭐ ${rating} &nbsp;|&nbsp; ${year} &nbsp;|&nbsp; ${lang} &nbsp;|&nbsp; <span style="opacity:.7">${badge}</span>`;

    const backdropPath = movie.backdrop_path || movie.poster_path;
    if (backdropPath) {
        const url = DEVICE_TIER === 'ELITE' ? `${IMG_URL}${backdropPath}` : `${IMG_URL_W1280}${backdropPath}`;
        preloadImage(url).then(ok => {
            if (!ok) return;
            heroBackdrop.style.backgroundImage = `url(${url})`;
            heroBackdrop.classList.add('loaded');
        });
    }

    movie._resolvedType = type;
    const heroPlayBtn = getEl('heroPlayBtn');
    const heroInfoBtn = getEl('heroInfoBtn');
    if (heroPlayBtn) heroPlayBtn.onclick = () => { playAudio('soundClick', 0.1); playVideo(movie.id, type); };
    if (heroInfoBtn) heroInfoBtn.onclick = () => { playAudio('soundClick', 0.1); openModal(movie); };
}

// ============================================================
// ROW BUILDER
// ============================================================

function buildRow(title, movies, isOriginal = false, forceType = null) {
    if (!Array.isArray(movies) || movies.length === 0) return;

    const row = document.createElement('div');
    row.className = 'row' + (isOriginal ? ' original' : '');
    row.innerHTML = `
        <h3 class="row-header">${title}</h3>
        <div class="slider-wrapper">
            <button class="slider-btn left" aria-label="Scroll left"><i class="ph ph-caret-left"></i></button>
            <div class="slider-container">
                <div class="slider"></div>
            </div>
            <button class="slider-btn right" aria-label="Scroll right"><i class="ph ph-caret-right"></i></button>
        </div>`;

    const slider   = row.querySelector('.slider');
    const btnLeft  = row.querySelector('.slider-btn.left');
    const btnRight = row.querySelector('.slider-btn.right');
    const frag     = document.createDocumentFragment();
    const SCROLL_AMT = IS_MOBILE ? 280 : 600;

    btnLeft.onclick  = e => { e.stopPropagation(); playAudio('soundClick', 0.08); slider.scrollBy({ left: -SCROLL_AMT, behavior: 'smooth' }); };
    btnRight.onclick = e => { e.stopPropagation(); playAudio('soundClick', 0.08); slider.scrollBy({ left:  SCROLL_AMT, behavior: 'smooth' }); };

    const updateArrows = rafThrottle(() => {
        const atStart = slider.scrollLeft <= 10;
        const atEnd   = slider.scrollLeft >= slider.scrollWidth - slider.clientWidth - 10;
        btnLeft.style.opacity        = atStart ? '0' : '1';
        btnRight.style.opacity       = atEnd   ? '0' : '1';
        btnLeft.style.pointerEvents  = atStart ? 'none' : 'auto';
        btnRight.style.pointerEvents = atEnd   ? 'none' : 'auto';
    });

    slider.addEventListener('scroll',      updateArrows, { passive: true });
    slider.addEventListener('touchend',    () => setTimeout(updateArrows, 80), { passive: true });
    slider.addEventListener('touchcancel', () => setTimeout(updateArrows, 80), { passive: true });
    setTimeout(updateArrows, 150);

    movies.forEach(movie => {
        const path = isOriginal
            ? (movie.backdrop_path || movie.poster_path)
            : (movie.poster_path   || movie.backdrop_path);
        if (!path) return;

        const card      = document.createElement('div');
        card.className  = 'movie-card';
        const posterUrl = DEVICE_TIER === 'ELITE'
            ? `https://image.tmdb.org/t/p/w780${path}`
            : `https://image.tmdb.org/t/p/w342${path}`;
        const altText = movie.title || movie.name || '';
        const year    = (movie.release_date || movie.first_air_date || '').split('-')[0] || '';
        const rating  = movie.vote_average ? (Math.round(movie.vote_average * 10) / 10).toFixed(1) : '';

        card.innerHTML = `
            <img src="${posterUrl}" loading="lazy" decoding="async" class="high-res-img"
                 alt="${altText}" width="195" height="295">
            <div class="card-overlay">
                <h4>${altText}</h4>
                <div class="card-meta">
                    <span>${year}</span>
                    <span>${rating ? '⭐ ' + rating : ''}</span>
                </div>
            </div>`;

        const itemType = forceType === 'trending'
            ? (movie.media_type || (movie.title ? 'movie' : 'tv'))
            : (forceType || movie.media_type || (movie.title ? 'movie' : 'tv'));
        movie._resolvedType = itemType;

        card.onclick = e => {
            e.stopPropagation();
            playAudio('soundClick', 0.1);
            openModal(movie);
        };

        frag.appendChild(card);
    });

    slider.appendChild(frag);
    rowsContainer.appendChild(row);

    new IntersectionObserver((entries, obs) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) { entry.target.classList.add('visible'); obs.unobserve(entry.target); }
        });
    }, { threshold: 0.05 }).observe(row);
}

// ============================================================
// MODAL
// ============================================================

async function openModal(movie) {
    if (!movie) return;
    playAudio('soundModal', 0.1);
    modal.classList.add('active');
    lockBodyScroll();

    const modalTitle    = getEl('modalTitle');
    const modalOverview = getEl('modalOverview');
    const modalCast     = getEl('modalCast');
    const modalGenres   = getEl('modalGenres');
    const modalMeta     = getEl('modalMeta');
    const tvSelectors   = getEl('tvSelectors');
    const modalPlayBtn  = getEl('modalPlayBtn');

    // Reset recommendations section
    const recSection = getEl('recommendedSection');
    if (recSection) recSection.style.display = 'none';

    const type = movie._resolvedType || movie.media_type || (movie.title ? 'movie' : 'tv');

    // Instant fill with already-known data
    if (modalTitle)    modalTitle.textContent    = movie.title || movie.name || '';
    if (modalOverview) modalOverview.textContent = movie.overview || '';
    if (modalCast)   { modalCast.textContent = ''; modalCast.classList.add('skeleton-text'); }
    if (modalGenres) { modalGenres.textContent = ''; modalGenres.classList.add('skeleton-text'); }

    // Background image immediately
    const bgPath = movie.backdrop_path || movie.poster_path;
    if (bgPath) {
        const bgUrl = DEVICE_TIER === 'ELITE' ? `${IMG_URL}${bgPath}` : `${IMG_URL_W1280}${bgPath}`;
        preloadImage(bgUrl).then(ok => {
            if (!ok) return;
            const heroBg = document.querySelector('.modal-hero-bg');
            if (heroBg) heroBg.style.backgroundImage = `url(${bgUrl})`;
        });
    }

    buildLangOptions(movie.spoken_languages, movie.original_language);

    // Fetch details + recommendations in parallel
    const [details, recItems] = await Promise.all([
        fetchDetails(movie.id, type),
        fetchRecommendations(movie.id, type),
    ]);

    if (!details || !modal.classList.contains('active')) return;

    if (modalCast) {
        modalCast.classList.remove('skeleton-text');
        modalCast.textContent = details.credits?.cast?.slice(0, 6).map(c => c.name).join(', ') || '—';
    }
    if (modalGenres) {
        modalGenres.classList.remove('skeleton-text');
        modalGenres.textContent = details.genres?.map(g => g.name).join(', ') || '—';
    }
    if (modalMeta) {
        const year    = (details.release_date || details.first_air_date || '').split('-')[0] || '—';
        const rating  = details.vote_average
            ? (Math.round(details.vote_average * 10) / 10).toFixed(1) : '—';
        const runtime = details.runtime
            ? `${Math.floor(details.runtime / 60)}h ${details.runtime % 60}m`
            : details.number_of_seasons
            ? `${details.number_of_seasons} Season${details.number_of_seasons > 1 ? 's' : ''}`
            : '';
        modalMeta.innerHTML = `<span>⭐ ${rating}</span><span>${year}</span>${runtime ? `<span>${runtime}</span>` : ''}`;
    }

    buildLangOptions(details.spoken_languages, details.original_language);

    // TV season/episode selectors
    if (tvSelectors) {
        const validSeasons = Array.isArray(details.seasons)
            ? details.seasons.filter(s => s.season_number > 0 && s.episode_count > 0) : [];

        if (type === 'tv' && validSeasons.length > 0) {
            tvSelectors.style.display = 'flex';
            const sSelect = getEl('seasonSelect');
            const eSelect = getEl('episodeSelect');
            if (sSelect && eSelect) {
                sSelect.innerHTML = validSeasons
                    .map(s => `<option value="${s.season_number}">Season ${s.season_number}</option>`).join('');
                const populateEps = count => {
                    eSelect.innerHTML = Array.from({ length: count }, (_, i) =>
                        `<option value="${i + 1}">Episode ${i + 1}</option>`).join('');
                };
                populateEps(validSeasons[0].episode_count);
                sSelect.onchange = e => {
                    const found = validSeasons.find(s => s.season_number == e.target.value);
                    if (found) populateEps(found.episode_count);
                };
            }
        } else {
            tvSelectors.style.display = 'none';
        }
    }

    if (modalPlayBtn) {
        modalPlayBtn.onclick = () => {
            const s      = getEl('seasonSelect')?.value  || 1;
            const ep     = getEl('episodeSelect')?.value || 1;
            const server = getEl('serverSelect')?.value  || 'vidlink';
            playAudio('soundClick', 0.1);
            playVideo(movie.id, type, server, s, ep);
        };
    }

    // Render recommendations — clicking one opens its modal
    renderRecommendations(recItems, openModal);
}

function closeDetailsModal() {
    modal.classList.remove('active');
    const recSection = getEl('recommendedSection');
    if (recSection) recSection.style.display = 'none';
    unlockBodyScroll();
    setTimeout(unlockAllSliders, 60);
}

function closeAdguardModal() {
    adguardModal.classList.remove('active');
    unlockBodyScroll();
}

function closeHrModal() {
    hrModal.classList.remove('active');
    unlockBodyScroll();
}

// ============================================================
// VIDEO
// ============================================================

function playVideo(id, type, server = 'vidlink', s = 1, ep = 1) {
    let url = '';
    const isMovie = type === 'movie';

    switch (server) {
        case 'vidlink':
            url = isMovie
                ? `https://vidlink.pro/movie/${id}?primaryColor=fbbf24`
                : `https://vidlink.pro/tv/${id}/${s}/${ep}?primaryColor=fbbf24`;
            break;
        case 'vidsrc':
            url = isMovie
                ? `https://vidsrc.to/embed/movie/${id}`
                : `https://vidsrc.to/embed/tv/${id}/${s}/${ep}`;
            break;
        case 'super':
            url = isMovie
                ? `https://superembed.stream/movie/${id}`
                : `https://superembed.stream/tv/${id}/${s}/${ep}`;
            break;
        case 'trailer': {
            const cKey   = `${BASE_URL}/${type}/${id}?api_key=${API_KEY}&language=en-US&append_to_response=credits,videos,spoken_languages,seasons`;
            const cached = apiCache.get(cKey);
            const t = cached?.videos?.results?.find(v => v.site === 'YouTube' && v.type === 'Trailer');
            if (t) url = `https://www.youtube.com/embed/${t.key}?autoplay=1`;
            break;
        }
    }

    if (!url) { console.warn('[AuraFlix] No URL for server:', server); return; }
    youtubePlayer.src = url;
    videoModal.classList.add('active');
    lockBodyScroll();
}

function stopVideo() {
    videoModal.classList.remove('active');
    youtubePlayer.src = '';
    unlockBodyScroll();
    // Critical: re-enable frozen sliders after iframe closes on iOS/Android
    setTimeout(unlockAllSliders, 100);
}

// ============================================================
// SEARCH
// ============================================================

async function performSearch(query) {
    const grid = getEl('searchResultsGrid');
    if (!grid) return;
    grid.innerHTML = '<p style="color:var(--text-secondary);padding:10px 0">Searching…</p>';

    if (searchController) searchController.abort();
    searchController = new AbortController();

    const url     = `${BASE_URL}/search/multi?api_key=${API_KEY}&language=en-US&query=${encodeURIComponent(query)}`;
    const results = await fetchData(url, searchController.signal);
    if (results === null) return;

    grid.innerHTML = '';
    const filtered = Array.isArray(results) ? results.filter(r => r.poster_path) : [];

    if (filtered.length === 0) {
        grid.innerHTML = '<p style="color:var(--text-secondary);padding:10px 0">No results found.</p>';
        return;
    }

    filtered.forEach(item => {
        const card = document.createElement('div');
        card.className = 'movie-card visible';
        const t = item.media_type || (item.title ? 'movie' : 'tv');
        item._resolvedType = t;
        card.innerHTML = `
            <img src="${IMG_URL_W500}${item.poster_path}" loading="lazy" alt="${item.title || item.name || ''}">
            <div class="card-overlay"><h4>${item.title || item.name || ''}</h4></div>`;
        card.onclick = () => {
            playAudio('soundClick', 0.1);
            searchOverlay.classList.remove('active');
            searchOverlay.style.display = 'none';
            unlockBodyScroll();
            openModal(item);
        };
        grid.appendChild(card);
    });

    setTimeout(initSoundListeners, 0);
}

// ============================================================
// GLOBAL LISTENERS
// ============================================================

function setupGlobalListeners() {
    // Nav section switching
    document.querySelectorAll('.nav-links a[data-section]').forEach(a => {
        a.addEventListener('click', e => {
            e.preventDefault();
            playAudio('soundClick', 0.1);
            renderSection(a.dataset.section);
            window.scrollTo({ top: 0, behavior: 'smooth' });
        });
    });

    // Nav buttons
    const adguardBtn = getEl('adguardBtn');
    const hrLogoBtn  = getEl('hrLogoBtn');
    if (adguardBtn) adguardBtn.onclick = () => { playAudio('soundModal', 0.08); adguardModal.classList.add('active'); lockBodyScroll(); };
    if (hrLogoBtn)  hrLogoBtn.onclick  = () => { playAudio('soundModal', 0.08); hrModal.classList.add('active');      lockBodyScroll(); };

    // HR logo click-only animation
    if (hrLogoBtn) {
        hrLogoBtn.addEventListener('click', () => {
            hrLogoBtn.classList.remove('hr-logo-anim');
            void hrLogoBtn.offsetWidth;
            hrLogoBtn.classList.add('hr-logo-anim');
        });
        hrLogoBtn.addEventListener('animationend', () => hrLogoBtn.classList.remove('hr-logo-anim'));
    }

    // Pause ambient animations when off-screen
    const bgAnimEls = document.querySelectorAll('.particles-global, .hero-ambient-glow');
    if (bgAnimEls.length && 'IntersectionObserver' in window) {
        const obs = new IntersectionObserver(entries => {
            entries.forEach(e => {
                e.target.style.animationPlayState = e.isIntersecting ? 'running' : 'paused';
            });
        }, { threshold: 0 });
        bgAnimEls.forEach(el => { el.style.animationPlayState = 'paused'; obs.observe(el); });
    }

    // Close buttons
    const closeModalBtn   = getEl('closeModal');
    const closeVideoBtn   = getEl('closeVideo');
    const closeAdguardBtn = getEl('closeAdguardModal');
    const hrCloseBtn      = getEl('hrModalClose');
    const adguardDoneBtn  = getEl('adguardDoneBtn');

    if (closeModalBtn)   closeModalBtn.onclick   = e => { e.stopPropagation(); closeDetailsModal(); };
    if (closeVideoBtn)   closeVideoBtn.onclick   = e => { e.stopPropagation(); stopVideo(); };
    if (closeAdguardBtn) closeAdguardBtn.onclick = e => { e.stopPropagation(); closeAdguardModal(); };
    if (hrCloseBtn)      hrCloseBtn.onclick      = e => { e.stopPropagation(); closeHrModal(); };
    if (adguardDoneBtn)  adguardDoneBtn.onclick  = () => closeAdguardModal();

    // Backdrop clicks — close on tap outside content
    if (modal)        modal.onclick        = e => { if (e.target === modal)        closeDetailsModal(); };
    if (videoModal)   videoModal.onclick   = e => { if (e.target === videoModal)   stopVideo(); };
    if (adguardModal) adguardModal.onclick = e => { if (e.target === adguardModal) closeAdguardModal(); };
    if (hrModal)      hrModal.onclick      = e => { if (e.target === hrModal)      closeHrModal(); };

    // Escape key
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if      (videoModal?.classList.contains('active'))   stopVideo();
        else if (modal?.classList.contains('active'))        closeDetailsModal();
        else if (adguardModal?.classList.contains('active')) closeAdguardModal();
        else if (hrModal?.classList.contains('active'))      closeHrModal();
        else if (searchOverlay?.classList.contains('active')) {
            searchOverlay.classList.remove('active');
            searchOverlay.style.display = 'none';
            unlockBodyScroll();
        }
    });

    // Search input
    const searchInput = getEl('searchInput');
    if (searchInput) {
        searchInput.addEventListener('input', e => {
            const q = e.target.value.trim();
            clearTimeout(searchTimer);
            if (q.length > 2) {
                searchOverlay.style.display = '';
                searchOverlay.classList.add('active');
                lockBodyScroll();
                searchTimer = setTimeout(() => performSearch(q), SEARCH_DEBOUNCE_MS);
            } else {
                searchOverlay.classList.remove('active');
                searchOverlay.style.display = 'none';
                unlockBodyScroll();
                if (searchController) { searchController.abort(); searchController = null; }
            }
        });
    }

    // Navbar scroll — RAF throttled
    let _scrollTicking = false;
    window.addEventListener('scroll', () => {
        if (!_scrollTicking) {
            requestAnimationFrame(() => {
                navbar.classList.toggle('scrolled', window.scrollY > 50);
                _scrollTicking = false;
            });
            _scrollTicking = true;
        }
    }, { passive: true });

    // INSTAGRAM IN-APP BROWSER FIX: repaint on tab return
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            setTimeout(() => {
                unlockAllSliders();
                navbar.classList.toggle('scrolled', window.scrollY > 50);
            }, 200);
        }
    });

    // iOS resize spam debounce — address bar show/hide fires 20–30 resize events
    const handleResize = debounce(() => {
        document.querySelectorAll('.slider').forEach(slider => {
            const wrapper = slider.closest('.slider-wrapper');
            if (!wrapper) return;
            const atEnd   = slider.scrollLeft >= slider.scrollWidth - slider.clientWidth - 10;
            const atStart = slider.scrollLeft <= 10;
            const btnR = wrapper.querySelector('.slider-btn.right');
            const btnL = wrapper.querySelector('.slider-btn.left');
            if (btnR) btnR.style.opacity = atEnd   ? '0' : '1';
            if (btnL) btnL.style.opacity = atStart ? '0' : '1';
        });
    }, 150);
    window.addEventListener('resize', handleResize, { passive: true });

    // First touch anywhere → unlock audio for iOS
    document.addEventListener('touchstart', unlockAudioContext, { once: true, passive: true });
    document.addEventListener('pointerdown', unlockAudioContext, { once: true, passive: true });
}

// ============================================================
// BOOT
// ============================================================
document.addEventListener('DOMContentLoaded', initApp);
