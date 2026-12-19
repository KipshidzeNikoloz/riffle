from backend import extractor


def test_sanitize_html_strips_xss_and_unsafe_urls():
    dirty = """
    <div id="card-stage" onclick="alert(1)">
      <p style="color:red">Hello <a href="javascript:alert(2)">bad</a> and <a href="https://example.com/ok">good</a>.</p>
      <script>window.pwned = true;</script>
      <iframe src="https://evil.example"></iframe>
      <img src="javascript:alert(3)" onerror="alert(4)" />
      <img src="https://example.com/photo.jpg" alt="safe" />
    </div>
    """
    clean = extractor.sanitize_html(dirty)
    assert "<script" not in clean.lower()
    assert "<iframe" not in clean.lower()
    assert "onclick" not in clean.lower()
    assert "onerror" not in clean.lower()
    assert "javascript:" not in clean.lower()
    assert 'id="card-stage"' not in clean
    assert 'style="' not in clean.lower()
    assert "https://example.com/ok" in clean
    assert "https://example.com/photo.jpg" in clean


def test_extract_article_long_essay_creates_highlight_trailer_and_resume_anchor():
    paragraphs = [
        f"<p>Paragraph {i}: Independent writing thrives when readers can dip in without inbox guilt and explore thoughtful essays across the open web.</p>"
        for i in range(1, 95)
    ]
    raw_html = f"""
    <html>
      <head><title>Long Indie Web Essay</title></head>
      <body>
        <article>
          <h1>Long Indie Web Essay</h1>
          <p>Sorry I haven't posted in a while, life has been busy!</p>
          {''.join(paragraphs[:10])}
          <blockquote>A river does not ask you to drink every gallon that passes.</blockquote>
          <h2>Why notebooks outlast feeds</h2>
          {''.join(paragraphs[10:])}
        </article>
      </body>
    </html>
    """
    result = extractor.extract_article_from_html(raw_html, "https://example.com/essay")
    assert result["wordCount"] >= 1400
    assert result["carouselMode"] == "highlight-trailer"
    assert any(b.get("isResumeAnchor") for b in result["blocks"])
    assert 'data-resume-anchor="true"' in result["readerHtml"]
    assert result["estimatedReadMinutes"] >= 5


def test_sanitize_html_strips_private_and_internal_urls_but_keeps_public():
    dirty = """
    <p>
      <a href="http://localhost:8000/secret">local</a>
      <a href="http://127.0.0.1/admin">loop</a>
      <a href="http://10.0.0.5/private">rfc1918</a>
      <a href="http://2130706433/x">legacy</a>
      <a href="http://0x7f.0.0.1/x">hexloop</a>
      <a href="http://127.1/x">shortloop</a>
      <a href="http://[::1]/x">v6loop</a>
      <a href="http://printer.local/x">mdns</a>
      <a href="http://intranet/x">singlelabel</a>
      <a href="http://service.internal/x">internal</a>
      <a href="https://example.com/public">pub</a>
      <img src="http://192.168.1.2/x.png" alt="privateimg" />
      <img src="http://[::ffff:127.0.0.1]/x.png" alt="mappedimg" />
      <img src="http://169.254.1.1/x.png" alt="linklocalimg" />
      <img src="https://example.com/photo.jpg" alt="publicimg" />
    </p>
    """
    clean = extractor.sanitize_html(dirty)
    for bad in (
        "localhost",
        "127.0.0.1",
        "10.0.0.5",
        "2130706433",
        "0x7f.0.0.1",
        "127.1",
        "[::1]",
        "printer.local",
        "intranet",
        "service.internal",
        "192.168.1.2",
        "::ffff:127.0.0.1",
        "169.254.1.1",
    ):
        assert bad not in clean
    # Private link text is preserved after unwrapping; public links/images stay.
    assert "local" in clean and "singlelabel" in clean
    assert 'href="https://example.com/public"' in clean
    assert "https://example.com/photo.jpg" in clean


def _hero_article_html(og_image: str, width: str | None = None, height: str | None = None) -> str:
    metas = f'<meta property="og:image" content="{og_image}">'
    if width is not None:
        metas += f'<meta property="og:image:width" content="{width}">'
    if height is not None:
        metas += f'<meta property="og:image:height" content="{height}">'
    return f"""
    <html>
      <head><title>Hero Test</title>{metas}</head>
      <body>
        <article>
          <h1>Hero Test</h1>
          <p>Thoughtful independent writing about calm reading, open web publishing, and taking time with ideas without being rushed by a feed.</p>
        </article>
      </body>
    </html>
    """


def test_hero_image_rejects_logos_badges_share_cards_and_bad_urls_even_when_large():
    for url in (
        "https://example.com/assets/site-logo.png",
        "https://example.com/img/avatar-1200.jpg",
        "https://example.com/static/badge.png",
        "https://example.com/wp-content/uploads/share-card.jpg",
        "https://example.com/acbj/default-share-card.jpg",
        "https://example.com/default_share.png",
        "https://example.com/favicon.ico",
        "https://example.com/spritesheet.png",
    ):
        assert not extractor._is_acceptable_hero_image(url, "1200", "800"), url

    # Legitimate editorial photos still pass, with or without dimensions.
    photo = "https://example.com/photos/forest-sunset.jpg"
    assert extractor._is_acceptable_hero_image(photo, "1200", "800")
    assert extractor._is_acceptable_hero_image(photo)

    # Known dimensions must meet minimums and avoid extreme banner ratios.
    assert not extractor._is_acceptable_hero_image(photo, "120", "90")
    assert not extractor._is_acceptable_hero_image(photo, "1200", "150")
    assert not extractor._is_acceptable_hero_image(photo, "150", "1200")


def test_extract_hero_image_validates_og_dimensions_and_rejects_bad_covers():
    photo = "https://example.com/photos/forest-sunset.jpg"
    valid = extractor.extract_article_from_html(
        _hero_article_html(photo, "1200", "800"), "https://example.com/post"
    )
    assert valid["heroImage"]["url"] == photo

    logo = extractor.extract_article_from_html(
        _hero_article_html("https://example.com/assets/site-logo.png", "1200", "800"),
        "https://example.com/post",
    )
    assert logo["heroImage"] is None

    tiny = extractor.extract_article_from_html(
        _hero_article_html(photo, "120", "90"), "https://example.com/post"
    )
    assert tiny["heroImage"] is None

    banner = extractor.extract_article_from_html(
        _hero_article_html(photo, "1200", "150"), "https://example.com/post"
    )
    assert banner["heroImage"] is None


def test_duplicate_hero_image_is_removed_from_reader_html_and_blocks():
    hero_url = "https://example.com/photos/cover.jpg"
    raw_html = """
    <html>
      <head>
        <title>Duplicate Cover</title>
        <meta property="og:image" content="https://example.com/photos/cover.jpg">
      </head>
      <body><article><p>Short body.</p></article></body>
    </html>
    """
    fallback_html = """
    <p>Short body.</p>
    <figure><img src="https://example.com/photos/cover.jpg" alt="cover" /></figure>
    <p>Another paragraph with a different image below.</p>
    <figure><img src="https://example.com/photos/other.jpg" alt="other" /></figure>
    """
    result = extractor.extract_article_from_html(
        raw_html, "https://example.com/post", fallback_html=fallback_html
    )
    assert result["heroImage"]["url"] == hero_url
    assert hero_url not in result["readerHtml"]
    assert "https://example.com/photos/other.jpg" in result["readerHtml"]
    image_urls = [b.get("url") for b in result["blocks"] if b.get("type") == "image"]
    assert hero_url not in image_urls
    assert "https://example.com/photos/other.jpg" in image_urls


def test_meta_openers_are_filtered_and_hook_prefers_sentence_boundary():
    for opener in (
        "Author's note: In this final article we wrap up the series.",
        "Author's Note — A brief aside before we begin.",
        "Editor's note: This piece was updated after publication.",
        "Cross-posted from my personal newsletter.",
        "Update: Corrected the publication date.",
        "Updated: Corrected a typo in the title.",
        "Note from the author: Thanks for reading.",
        "Disclosure: I work at the company mentioned here.",
        "Correction: An earlier version misstated the figure.",
    ):
        assert extractor._is_meta_opener(opener), opener

    assert not extractor._is_meta_opener("Updates to the compiler improved build speed.")
    assert not extractor._is_meta_opener("The author's notebook lay open on the desk.")

    opener_text = "Author's Note — In this final article we reflect on the series."
    first_sentence = (
        "The opening sentence introduces the argument carefully and gives readers a calm, "
        "concrete sense of what this essay is about without wasting time on throat clearing "
        "or opening announcements."
    )
    second_sentence = (
        " A second sentence continues with far more detail than any cover card could "
        "reasonably hold and keeps going well beyond the two hundred sixty character limit "
        "so the excerpt has to stop at a clean punctuation mark instead of chopping a clause "
        "in half or appending a mid-sentence fragment from another paragraph."
    )
    blocks = [
        {
            "type": "paragraph",
            "text": opener_text,
            "wordCount": 11,
            "highlightScore": 1.0,
            "isResumeAnchor": False,
        },
        {
            "type": "paragraph",
            "text": first_sentence + second_sentence,
            "wordCount": 50,
            "highlightScore": 0.5,
            "isResumeAnchor": False,
        },
        {
            "type": "paragraph",
            "text": "A closing thought that should not be needed because the hook already ends cleanly.",
            "wordCount": 14,
            "highlightScore": 0.4,
            "isResumeAnchor": False,
        },
    ]

    hook = extractor._extract_hook_excerpt(blocks, title="Untitled")
    assert hook == first_sentence + second_sentence
    assert hook.endswith(".")
    assert "…" not in hook
    assert "Author's Note" not in hook
    assert 260 < len(hook) <= 520

    # Fallback truncation still stays within the new budget when no sentence boundary exists.
    no_boundary = extractor._extract_hook_excerpt(
        [{"type": "paragraph", "text": "word " * 200, "wordCount": 200}],
        title="Untitled",
    )
    assert len(no_boundary) <= 520
    assert no_boundary.endswith("…")

    slides = extractor._build_slides(blocks, "highlight-trailer", 5)
    slide_texts = [
        block.get("text", "")
        for slide in slides
        for block in slide.get("blocks", [])
        if block.get("text")
    ]
    assert all(opener_text not in text for text in slide_texts)


def test_sanitize_html_preserves_bdi_and_valid_lang_dir_attributes():
    dirty = """
    <div>
      <p lang="ar-EG" dir="rtl">مرحبا <bdi>Name</bdi></p>
      <span lang="bad lang!" dir="sideways">x</span>
    </div>
    """
    clean = extractor.sanitize_html(dirty)
    assert 'lang="ar-EG"' in clean
    assert 'dir="rtl"' in clean
    assert "<bdi>Name</bdi>" in clean
    assert 'lang="bad lang!"' not in clean
    assert 'dir="sideways"' not in clean


def test_extracted_blocks_have_stable_unique_block_ids():
    raw = (
        "<html><body><article><h1>Heading</h1>"
        "<p>" + ("Repeatable paragraph text for stable blocks. " * 8) + "</p>"
        "<blockquote>A useful pull quote for the reader.</blockquote>"
        "</article></body></html>"
    )
    first = extractor.extract_article_from_html(raw, "https://example.org/block-ids")
    second = extractor.extract_article_from_html(raw, "https://example.org/block-ids")
    ids = [block.get("blockId") for block in first["blocks"]]
    assert all(isinstance(bid, str) and bid.startswith("blk-") for bid in ids)
    assert len(ids) == len(set(ids))
    assert ids == [block.get("blockId") for block in second["blocks"]]


def test_extractor_survives_surrogates_tables_deep_nesting_and_slow_footer():
    import time

    text = " ".join(["Long paragraph text for the extractor stress test."] * 30)
    result = extractor.extract_article_from_html(f"<p>Hello \ud800 world. {text}</p>", "https://example.org/x")
    assert result["blocks"]

    table = "<table>" + "".join(
        "<tr>" + "".join(f"<td>Cell {r}-{c} text words</td>" for c in range(10)) + "</tr>"
        for r in range(200)
    ) + "</table>"
    table_result = extractor.extract_article_from_html(f"<article>{table}</article>", "https://example.org/table")
    assert len(table_result["blocks"]) < 2000
    assert len(table_result["blocks"]) <= extractor.MAX_BLOCKS + 2

    nested = "<div>" * 1200 + f"<p>{text}</p>" + "</div>" * 1200
    nested_result = extractor.extract_article_from_html(nested, "https://example.org/nested")
    assert nested_result is not None

    started = time.perf_counter()
    cleaned = extractor._strip_boilerplate_text(("The post " * 20000) + "nothing")
    elapsed = time.perf_counter() - started
    assert elapsed < 0.5
    assert cleaned
    assert extractor._strip_boilerplate_text("This post is public so feel free to share it.") == ""
    assert extractor._strip_boilerplate_text("Subscribe to get the latest posts sent to your email.") == ""
    assert extractor._strip_boilerplate_text("Powered by Ghost") == ""
    assert extractor._strip_boilerplate_text("Read more") == ""


def test_extractor_svg_url_scheme_and_attr_hardening():
    safe_svg = "data:image/svg+xml,%3Csvg%3E%3Crect/%3E%3C/svg%3E"
    assert extractor._is_safe_svg_data_uri(safe_svg)
    for bad in (
        "data:image/svg+xml,<svg><script>alert(1)</script></svg>",
        "data:image/svg+xml,<svg><s\x00cript>alert(1)</s\x00cript></svg>",
        'data:image/svg+xml,<svg><animate href="&#x6a;avascript:alert(1)"/></svg>',
        "data:image/svg+xml,<svg><use href=\"https://evil.example/x.svg#id\"/></svg>",
        "data:image/svg+xml,<svg>" + ("x" * 400000) + "</svg>",
    ):
        assert not extractor._is_safe_svg_data_uri(bad)

    dirty = """
    <p>
      <a href="https://user:pass@example.com/post">userinfo</a>
      <a href="http://64:ff9b::127.0.0.1/x">nat64</a>
      <a href="http://[bad">malformed</a>
      <a href="https://example.com/ok">ok</a>
      <td colspan="999999" rowspan="0">cell</td>
      <ol start="99999999"><li>one</li></ol>
    </p>
    """
    clean = extractor.sanitize_html(dirty)
    assert "user:pass" not in clean
    assert "64:ff9b" not in clean
    assert "http://[bad" not in clean
    assert 'href="https://example.com/ok"' in clean
    assert 'colspan="100"' in clean
    assert 'rowspan="0"' not in clean
    assert 'start="999999"' in clean
    domains = extractor._extract_outbound_domains(
        '<a href="http://[bad">bad</a><a href="https://outside.example/x">ok</a>',
        "https://example.org/post",
    )
    assert domains == ["outside.example"]


def test_extractor_duplicate_hero_keeps_best_dimensions_and_language_is_propagated():
    photo = "https://example.com/photos/cover.jpg"
    raw = f"""
    <html lang="ar" dir="rtl"><body><article>
      <h1>عنوان المقال</h1>
      <p>{("هذا نص عربي طويل لاختبار الاستخراج والحفاظ على اللغة والاتجاه في المحتوى الناتج." + " ") * 12}</p>
      <img src="{photo}" width="1200" height="800" alt="cover">
      <p>فقرة أخرى تحتوي على كلمات كافية لاختبار الاستخراج والاتجاه بشكل صحيح وواضح تماما.</p>
      <img src="{photo}" width="50" height="50" alt="tiny duplicate">
    </article></body></html>
    """
    result = extractor.extract_article_from_html(raw, "https://example.org/ar-post")
    assert result["language"] == "ar"
    assert 'lang="ar"' in result["readerHtml"]
    assert 'dir="rtl"' in result["readerHtml"]
    assert result["heroImage"] and result["heroImage"]["url"] == photo

def test_extract_article_strips_ad_and_empty_comments_boilerplate_from_reader():
    body = " ".join(
        ["Independent blogs reward slow reading with clear, specific paragraphs about the world."] * 12
    )
    raw_html = f"""
    <html><body><article>
      <h1>Notes from a quiet corner</h1>
      <p>{body}</p>
      <p>Subscribe to skip adsAdvertisement</p>
      <p>Advertisement</p>
      <p>No comments yet.</p>
      <p>{body}</p>
    </article></body></html>
    """
    result = extractor.extract_article_from_html(raw_html, "https://example.com/notes")
    html = result["readerHtml"]
    assert "Subscribe to skip ads" not in html
    assert "Advertisement" not in html
    assert "No comments yet" not in html
    texts = [b.get("text", "") for b in result["blocks"] if b.get("type") == "paragraph"]
    assert any("Independent blogs reward slow reading" in t for t in texts)
    assert all("Subscribe to skip ads" not in t for t in texts)
    assert all("No comments yet" not in t for t in texts)
