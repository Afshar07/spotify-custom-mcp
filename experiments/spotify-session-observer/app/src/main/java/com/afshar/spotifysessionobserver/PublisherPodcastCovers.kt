package com.afshar.spotifysessionobserver

import java.net.URL

/**
 * Public, reviewed episode links from the picker's curated catalog. This client-side
 * catalog also works against older Workers, which don't return artwork fields.
 * Use a listing's episode art first, then the same show's art if available.
 */
internal fun publisherPodcastCovers(episodeUrl: String?): List<URL> =
    when (episodeUrl) {
        "https://changelog.com/podcast/201" -> listOf(
            "https://cdn.changelog.com/uploads/covers/changelog-interviews-original.png?v=63848368174",
            "https://cdn.changelog.com/static/images/podcasts/podcast-original-f16d0363067166f241d080ee2e2d4a28.png",
        )
        "https://changelog.com/gotime/1" -> listOf(
            "https://cdn.changelog.com/uploads/covers/go-time-medium.png",
        )
        "https://changelog.com/news/100" -> listOf(
            "https://cdn.changelog.com/uploads/covers/changelog-news-original.png?v=63848365621",
        )
        "https://podcasts.apple.com/us/podcast/id1522543116?i=1000803057279" -> listOf(
            "https://is1-ssl.mzstatic.com/image/thumb/Podcasts221/v4/ad/69/ec/ad69ec6a-8b85-bcd2-f78a-52ddbbc4d250/mza_13549220526044938284.jpeg/300x300bb.jpg",
            "https://is1-ssl.mzstatic.com/image/thumb/Podcasts112/v4/64/b6/ac/64b6ac6d-aa04-2269-9b26-d2a0b634d90b/mza_9646180096483726997.jpg/300x300bb.jpg",
        )
        else -> emptyList()
    }.map(::URL)
