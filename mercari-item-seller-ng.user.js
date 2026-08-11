// ==UserScript==
// @name         メルカリ 商品・出品者NGフィルター
// @namespace    mercari-item-seller-ng-filter
// @version      2.0.0
// @description  メルカリの商品単体または出品者の商品を非表示にします
// @match        https://jp.mercari.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    const STORAGE_KEYS = {
        itemIds: 'mercariNgItemIdsV2',
        sellerIds: 'mercariNgSellerIdsV2',
        sellerCache: 'mercariSellerCacheV2',
    };

    const MAX_CONCURRENT_FETCHES = 3;
    const CACHE_LIMIT = 1000;

    let activeFetches = 0;
    const fetchQueue = [];
    const pendingItems = new Set();

    const getList = (key) => {
        const value = GM_getValue(key, []);
        return Array.isArray(value) ? value : [];
    };

    const saveList = (key, list) => {
        const cleaned = [...new Set(
            list
                .map(v => String(v).trim())
                .filter(Boolean)
        )];

        GM_setValue(key, cleaned);
        return cleaned;
    };

    const getCache = () => {
        const cache = GM_getValue(STORAGE_KEYS.sellerCache, {});

        return (
            cache &&
            typeof cache === 'object' &&
            !Array.isArray(cache)
        )
            ? cache
            : {};
    };

    const saveCache = (cache) => {
        const entries = Object.entries(cache);

        if (entries.length > CACHE_LIMIT) {
            entries
                .sort(
                    (a, b) =>
                        (a[1]?.time ?? 0) -
                        (b[1]?.time ?? 0)
                )
                .slice(0, entries.length - CACHE_LIMIT)
                .forEach(([itemId]) => {
                    delete cache[itemId];
                });
        }

        GM_setValue(STORAGE_KEYS.sellerCache, cache);
    };

    const getItemIdFromUrl = (url) => {
        try {
            const parsed = new URL(url, location.origin);

            const match =
                parsed.pathname.match(
                    /^\/item\/([^/?#]+)/
                );

            return match?.[1] ?? '';
        } catch {
            return '';
        }
    };

    const getSellerIdFromUrl = (url) => {
        try {
            const parsed = new URL(url, location.origin);

            const match =
                parsed.pathname.match(
                    /\/(?:user\/profile|seller)\/([^/?#]+)/
                );

            return match?.[1] ?? '';
        } catch {
            return '';
        }
    };

    /*
     * 商品カード本体を探す
     */
    const findCard = (link) => {
        const candidates = [
            link.closest('li'),
            link.closest('[role="listitem"]'),
            link.closest('article'),
            link.closest('section'),
            link.closest('div[data-testid]'),
        ].filter(Boolean);

        for (const candidate of candidates) {
            const itemLinks =
                candidate.querySelectorAll(
                    'a[href^="/item/"]'
                );

            if (
                itemLinks.length >= 1 &&
                candidate.textContent.trim().length < 2000
            ) {
                return candidate;
            }
        }

        let parent = link.parentElement;

        for (
            let i = 0;
            parent && i < 7;
            i += 1
        ) {
            const rect =
                parent.getBoundingClientRect();

            if (
                rect.width >= 100 &&
                rect.height >= 100 &&
                parent.textContent.trim().length < 1500
            ) {
                return parent;
            }

            parent = parent.parentElement;
        }

        return link;
    };

    const hideCard = (card, reason) => {
        if (!card) return;

        card.dataset.mercariNgHidden = 'true';
        card.dataset.mercariNgReason = reason;

        card.style.setProperty(
            'display',
            'none',
            'important'
        );
    };

    /*
     * 商品単体NGボタン
     */
    const addItemNgButton = (
        card,
        itemId
    ) => {
        if (
            !itemId ||
            card.querySelector('.mercari-item-ng-button')
        ) {
            return;
        }

        const button =
            document.createElement('button');

        button.type = 'button';
        button.className =
            'mercari-item-ng-button';

        button.textContent = 'NG';

        button.title =
            'この商品だけを非表示にする';

        Object.assign(
            button.style,
            {
                position: 'absolute',
                top: '4px',
                right: '4px',
                zIndex: '9999',
                padding: '3px 7px',
                border: '1px solid #777',
                borderRadius: '5px',
                background:
                    'rgba(255,255,255,0.94)',
                color: '#333',
                fontSize: '11px',
                fontWeight: 'bold',
                cursor: 'pointer',
            }
        );

        button.addEventListener(
            'click',
            (event) => {
                event.preventDefault();
                event.stopPropagation();

                const current =
                    getList(
                        STORAGE_KEYS.itemIds
                    );

                saveList(
                    STORAGE_KEYS.itemIds,
                    [...current, itemId]
                );

                hideCard(
                    card,
                    `商品ID：${itemId}`
                );
            }
        );

        if (
            getComputedStyle(card).position ===
            'static'
        ) {
            card.style.position = 'relative';
        }

        card.appendChild(button);
    };

    /*
     * 商品ページから出品者IDを取得
     */
    const fetchSellerId = async (
        itemId
    ) => {
        if (!itemId) return '';

        const cache = getCache();

        if (cache[itemId]?.sellerId) {
            return cache[itemId].sellerId;
        }

        try {
            const response = await fetch(
                `/item/${encodeURIComponent(itemId)}`,
                {
                    credentials: 'same-origin',
                }
            );

            if (!response.ok) {
                return '';
            }

            const html =
                await response.text();

            const patterns = [
                /\/user\/profile\/([^"'/?#<]+)/,
                /\/seller\/([^"'/?#<]+)/,
            ];

            let sellerId = '';

            for (const pattern of patterns) {
                const match =
                    html.match(pattern);

                if (match?.[1]) {
                    sellerId = match[1];
                    break;
                }
            }

            if (sellerId) {
                cache[itemId] = {
                    sellerId,
                    time: Date.now(),
                };

                saveCache(cache);
            }

            return sellerId;
        } catch (error) {
            console.debug(
                '[Mercari NG]',
                '出品者ID取得失敗',
                itemId,
                error
            );

            return '';
        }
    };

    /*
     * fetchが一気に走りすぎないよう制限
     */
    const runFetchQueue = () => {
        while (
            activeFetches <
                MAX_CONCURRENT_FETCHES &&
            fetchQueue.length > 0
        ) {
            const task =
                fetchQueue.shift();

            activeFetches += 1;

            task()
                .catch(() => {})
                .finally(() => {
                    activeFetches -= 1;
                    runFetchQueue();
                });
        }
    };

    const queueSellerCheck = (
        card,
        itemId
    ) => {
        if (
            !card ||
            !itemId ||
            pendingItems.has(itemId)
        ) {
            return;
        }

        pendingItems.add(itemId);

        fetchQueue.push(
            async () => {
                try {
                    const sellerId =
                        await fetchSellerId(
                            itemId
                        );

                    if (!sellerId) {
                        return;
                    }

                    const ngSellerIds =
                        new Set(
                            getList(
                                STORAGE_KEYS
                                    .sellerIds
                            )
                        );

                    if (
                        ngSellerIds.has(
                            sellerId
                        )
                    ) {
                        hideCard(
                            card,
                            `出品者ID：${sellerId}`
                        );
                    }
                } finally {
                    pendingItems.delete(
                        itemId
                    );
                }
            }
        );

        runFetchQueue();
    };

    /*
     * 検索結果などの商品一覧を処理
     */
    const processCards = () => {
        const ngItemIds =
            new Set(
                getList(
                    STORAGE_KEYS.itemIds
                )
            );

        const ngSellerIds =
            new Set(
                getList(
                    STORAGE_KEYS.sellerIds
                )
            );

        const links =
            document.querySelectorAll(
                'a[href^="/item/"]'
            );

        const processedCards =
            new Set();

        for (const link of links) {
            const card =
                findCard(link);

            if (
                !card ||
                processedCards.has(card)
            ) {
                continue;
            }

            processedCards.add(card);

            if (
                card.dataset
                    .mercariNgHidden ===
                'true'
            ) {
                continue;
            }

            const itemId =
                getItemIdFromUrl(
                    link.href
                );

            if (!itemId) continue;

            /*
             * 商品単体NG
             */
            if (
                ngItemIds.has(itemId)
            ) {
                hideCard(
                    card,
                    `商品ID：${itemId}`
                );

                continue;
            }

            /*
             * NGボタンを追加
             */
            addItemNgButton(
                card,
                itemId
            );

            /*
             * 出品者NGが存在するときだけ
             * 出品者を調べる
             */
            if (
                ngSellerIds.size > 0
            ) {
                queueSellerCheck(
                    card,
                    itemId
                );
            }
        }
    };

    /*
     * 商品ページに出品者NGボタンを表示
     */
    const addSellerNgButton = () => {
        if (
            !location.pathname.startsWith(
                '/item/'
            )
        ) {
            return;
        }

        if (
            document.querySelector(
                '#mercari-seller-ng-button'
            )
        ) {
            return;
        }

        const sellerLink =
            document.querySelector(
                'a[href*="/user/profile/"],' +
                'a[href*="/seller/"]'
            );

        if (!sellerLink) return;

        const sellerId =
            getSellerIdFromUrl(
                sellerLink.href
            );

        if (!sellerId) return;

        const button =
            document.createElement(
                'button'
            );

        button.id =
            'mercari-seller-ng-button';

        button.type = 'button';

        Object.assign(
            button.style,
            {
                position: 'fixed',
                right: '20px',
                bottom: '80px',
                zIndex: '2147483647',
                padding: '10px 14px',
                border: '1px solid #777',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: 'bold',
                cursor: 'pointer',
                boxShadow:
                    '0 2px 8px rgba(0,0,0,0.25)',
            }
        );

        const updateButton = () => {
            const ngSellerIds =
                new Set(
                    getList(
                        STORAGE_KEYS
                            .sellerIds
                    )
                );

            if (
                ngSellerIds.has(
                    sellerId
                )
            ) {
                button.textContent =
                    'NG出品者 登録済み';

                button.title =
                    'クリックでNG解除';

                button.style.background =
                    '#666';

                button.style.color =
                    '#fff';
            } else {
                button.textContent =
                    'この出品者をNG';

                button.title =
                    'この出品者の商品を非表示にする';

                button.style.background =
                    'rgba(255,255,255,0.96)';

                button.style.color =
                    '#333';
            }
        };

        button.addEventListener(
            'click',
            (event) => {
                event.preventDefault();
                event.stopPropagation();

                const current =
                    new Set(
                        getList(
                            STORAGE_KEYS
                                .sellerIds
                        )
                    );

                if (
                    current.has(
                        sellerId
                    )
                ) {
                    current.delete(
                        sellerId
                    );

                    saveList(
                        STORAGE_KEYS
                            .sellerIds,
                        [...current]
                    );

                    alert(
                        '出品者NGを解除しました'
                    );
                } else {
                    current.add(
                        sellerId
                    );

                    saveList(
                        STORAGE_KEYS
                            .sellerIds,
                        [...current]
                    );

                    alert(
                        'この出品者をNG登録しました'
                    );
                }

                updateButton();
            }
        );

        updateButton();

        document.body.appendChild(
            button
        );
    };

    /*
     * Tampermonkeyメニューからリスト編集
     */
    const editList = (
        key,
        title
    ) => {
        const current =
            getList(key);

        const input = prompt(
            `${title}\n\n` +
            '1行につき1件です。\n' +
            '空欄で全削除できます。',
            current.join('\n')
        );

        if (input === null) {
            return;
        }

        saveList(
            key,
            input.split(/\r?\n/)
        );

        location.reload();
    };

    GM_registerMenuCommand(
        'NG商品を編集',
        () => {
            editList(
                STORAGE_KEYS.itemIds,
                '非表示にする商品ID'
            );
        }
    );

    GM_registerMenuCommand(
        'NG出品者を編集',
        () => {
            editList(
                STORAGE_KEYS.sellerIds,
                '非表示にする出品者ID'
            );
        }
    );

    GM_registerMenuCommand(
        'NG商品をすべて解除',
        () => {
            if (
                !confirm(
                    '商品NGをすべて解除しますか？'
                )
            ) {
                return;
            }

            GM_setValue(
                STORAGE_KEYS.itemIds,
                []
            );

            location.reload();
        }
    );

    GM_registerMenuCommand(
        'NG出品者をすべて解除',
        () => {
            if (
                !confirm(
                    '出品者NGをすべて解除しますか？'
                )
            ) {
                return;
            }

            GM_setValue(
                STORAGE_KEYS.sellerIds,
                []
            );

            location.reload();
        }
    );

    GM_registerMenuCommand(
        'すべてのNGを解除',
        () => {
            if (
                !confirm(
                    '商品NGと出品者NGをすべて解除しますか？'
                )
            ) {
                return;
            }

            GM_setValue(
                STORAGE_KEYS.itemIds,
                []
            );

            GM_setValue(
                STORAGE_KEYS.sellerIds,
                []
            );

            GM_setValue(
                STORAGE_KEYS.sellerCache,
                {}
            );

            location.reload();
        }
    );

    /*
     * 初回実行
     */
    const run = () => {
        processCards();
        addSellerNgButton();
    };

    run();

    /*
     * メルカリは画面を動的生成するので監視
     */
    let timer = null;

    const scheduleRun = () => {
        clearTimeout(timer);

        timer = setTimeout(
            run,
            200
        );
    };

    const observer =
        new MutationObserver(
            scheduleRun
        );

    observer.observe(
        document.documentElement,
        {
            childList: true,
            subtree: true,
        }
    );

    window.addEventListener(
        'popstate',
        scheduleRun
    );
})();
