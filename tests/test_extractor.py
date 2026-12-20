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


def test_extractor_raster_data_uri_only_and_attr_hardening():
    safe_png = "data:image/png;base64,iVBORw0KGgo="
    safe_webp = "data:image/webp;base64,UklGRh4AAABXRUJQ"
    assert extractor._is_safe_raster_data_uri(safe_png)
    assert extractor._is_safe_raster_data_uri(safe_webp)
    for bad in (
        "data:image/svg+xml,%3Csvg%3E%3Crect/%3E%3C/svg%3E",
        "data:image/svg+xml,<svg><script>alert(1)</script></svg>",
        "data:image/svg+xml,<svg><s\x00cript>alert(1)</s\x00cript></svg>",
        'data:image/svg+xml,<svg><animate href="&#x6a;avascript:alert(1)"/></svg>',
        "data:image/svg+xml,<svg><use href=\"https://evil.example/x.svg#id\"/></svg>",
        "data:image/svg+xml,<svg>" + ("x" * 400000) + "</svg>",
        "data:image/png,<svg onload=alert(1)>",
    ):
        assert not extractor._is_safe_raster_data_uri(bad)
        assert not extractor._validate_url(bad, allow_raster_data=True)

    clean = extractor.sanitize_html(
        '<p><img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" alt="svg">'
        f'<img src="{safe_png}" alt="png"></p>'
    )
    assert "svg" not in clean.lower()
    assert safe_png in clean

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


def test_byline_boilerplate_preserves_prose_and_strips_real_byline_and_ctas():
    for prose in (
        "By the end of the afternoon the fog had lifted.",
        "By morning the river had returned to its banks.",
        "By the way, this argument matters for everyone reading.",
        "By September Everyone Had Moved On",
        "By Default Settings Are Safe",
        "Listen to this essay about the river and the way it moves each spring.",
        "Support our journalism by reading the rest of our stories.",
        "Some samples: this is not a stub but a sentence.",
    ):
        assert extractor._strip_boilerplate_text(prose) == prose
    for byline in (
        "By Jane Doe",
        "By Jane Doe | March 3, 2026",
        "Written by Jane Q. Doe",
        "Posted by Ada Lovelace on 2026-12-01",
        "By Jane Doe and John Smith",
    ):
        assert extractor._strip_boilerplate_text(byline) == "", byline
    for cta in (
        "Listen to this essay",
        "Get rid of the ads!",
        "Listen to this essay · 12 min",
        "Support Aeon",
        "Donate to Aeon",
        "Become a member",
        "Download the app",
        "Subscribe to our newsletter",
    ):
        assert extractor._strip_boilerplate_text(cta) == "", cta
    for stub in ("Some samples:", "For example:"):
        assert extractor._strip_boilerplate_text(stub) == "", stub
    real = (
        "Support for the proposal grew slowly among residents who had watched "
        "the old bridge fail for years and wanted something safer."
    )
    assert extractor._strip_boilerplate_text(real) == real


def test_extract_article_strips_aeon_ctas_and_preserves_byline_prose():
    body = (
        "Independent publications reward slow reading with careful paragraphs "
        "about attention, craft, and the open web. "
    )
    raw_html = f"""
    <html><head><title>Quiet Notes</title></head><body><article>
      <h1>Quiet Notes</h1>
      <p>By Jane Doe</p>
      <p>Listen to this essay</p>
      <p>Get rid of the ads!</p>
      <p>Support Aeon</p>
      <p>By the end of the afternoon the fog had lifted. {body * 8}</p>
      <p>{body * 8}</p>
    </article></body></html>
    """
    result = extractor.extract_article_from_html(raw_html, "https://example.org/quiet")
    html = result["readerHtml"]
    for boilerplate in (
        "By Jane Doe",
        "Listen to this essay",
        "Get rid of the ads!",
        "Support Aeon",
    ):
        assert boilerplate not in html
    assert "By the end of the afternoon the fog had lifted." in html
    block_texts = [b.get("text", "") for b in result["blocks"] if b.get("type") == "paragraph"]
    assert any("By the end of the afternoon the fog had lifted." in text for text in block_texts)
    assert all("Listen to this essay" not in text for text in block_texts)
    assert all("Get rid of the ads!" not in text for text in block_texts)


def test_highlight_trailer_slides_skip_ctas_and_hero_preview_and_pair_headings():
    hero1 = "The first paragraph already appears in the hero card and should not repeat as slide one."
    hero2 = "The second paragraph also appears in the hero card preview before the carousel starts."
    blocks = [
        {"type": "paragraph", "text": hero1, "wordCount": 15, "highlightScore": 0.95},
        {"type": "paragraph", "text": hero2, "wordCount": 15, "highlightScore": 0.94},
        {"type": "heading", "level": 2, "text": "tweets", "wordCount": 1, "highlightScore": 0.9},
        {
            "type": "paragraph",
            "text": "A substantive middle paragraph explores how slow reading changes attention and memory over time.",
            "wordCount": 14,
            "highlightScore": 0.6,
        },
        {
            "type": "paragraph",
            "text": "Donate today to support our independent journalism and keep the ads away from every reader.",
            "wordCount": 15,
            "highlightScore": 0.9,
        },
        {"type": "heading", "level": 2, "text": "Notebooks", "wordCount": 1, "highlightScore": 0.2},
        {
            "type": "paragraph",
            "text": "A second substantive passage explains why paper notebooks outlast fleeting feeds and algorithmic timelines.",
            "wordCount": 14,
            "highlightScore": 0.7,
        },
        {
            "type": "blockquote",
            "text": "A river does not ask you to drink every gallon that passes by your window.",
            "wordCount": 14,
            "highlightScore": 0.8,
        },
    ]
    slides = extractor._build_slides(blocks, "highlight-trailer", 8)
    content_slides = [slide for slide in slides if slide.get("kind") == "content"]
    assert content_slides
    for slide in content_slides:
        non_headings = [blk for blk in slide["blocks"] if blk.get("type") != "heading"]
        assert non_headings, slide
    texts = [blk.get("text", "") for slide in content_slides for blk in slide["blocks"]]
    assert hero1 not in texts and hero2 not in texts
    assert all("Donate today" not in text for text in texts)
    assert all("Listen to this essay" not in text for text in texts)
    tweets_slide = next(
        slide for slide in content_slides if any(blk.get("text") == "tweets" for blk in slide["blocks"])
    )
    assert any(blk.get("type") == "paragraph" for blk in tweets_slide["blocks"])


def test_extract_article_multiblock_fixture_reuses_single_content_parse(monkeypatch):
    paragraphs = "".join(
        f'<p>Section {i} explores slow reading with <a href="/posts/{i}">a relative link</a>, '
        f"<em>emphasis</em>, and careful sentences about open publishing, attention, and "
        f"independent writing without algorithmic noise or inbox guilt.</p>"
        for i in range(12)
    )
    raw_html = f"""
    <html><head><title>Multiblock Fixture</title>
      <meta property="og:image" content="https://example.com/hero/cover.jpg">
      <script>window.pwned = true;</script>
    </head><body><article>
      <h1>Multiblock Fixture</h1>
      {paragraphs}
      <h2>Lists and media</h2>
      <ul><li>First list item with useful detail.</li><li>Second list item with useful detail.</li></ul>
      <figure><img src="/img/photo.jpg" alt="Scene caption" width="800" height="600">
        <figcaption>A caption for the scene.</figcaption></figure>
      <pre><code class="language-python">def hello():\n    return 'world'\n\nprint(hello())</code></pre>
      <blockquote><p>A river does not ask you to drink every gallon that passes.</p></blockquote>
      <p>By Jane Doe</p>
      <p>Subscribe to our newsletter</p>
    </article></body></html>
    """

    parses = []
    real_soup = extractor.BeautifulSoup

    def counting_soup(*args, **kwargs):
        parses.append(args[1] if len(args) > 1 else kwargs.get("features"))
        return real_soup(*args, **kwargs)

    monkeypatch.setattr(extractor, "BeautifulSoup", counting_soup)
    result = extractor.extract_article_from_html(raw_html, "https://example.com/essay")

    # One lxml parse for the raw page + one for the extracted content; sanitize,
    # boilerplate stripping, block walking, and serialization reuse the soup.
    assert len(parses) <= 3, parses
    assert set(parses) == {"lxml"}
    block_types = {block["type"] for block in result["blocks"]}
    assert {"heading", "list", "image", "code", "blockquote"} <= block_types
    code_block = next(block for block in result["blocks"] if block["type"] == "code")
    assert code_block["language"] == "python"
    assert any(block["type"] == "image" and block["url"] == "https://example.com/img/photo.jpg"
               for block in result["blocks"])
    assert 'href="https://example.com/posts/0"' in result["readerHtml"]
    assert "<script" not in result["readerHtml"].lower()
    assert "By Jane Doe" not in result["readerHtml"]
    assert "Subscribe to our newsletter" not in result["readerHtml"]

def test_trafilatura_extract_disables_comments_and_ignores_xml_declaration(monkeypatch):
    import warnings
    from bs4 import XMLParsedAsHTMLWarning

    captured = {}
    real_extract = extractor.trafilatura.extract

    def spy_extract(*args, **kwargs):
        captured.update(kwargs)
        return real_extract(*args, **kwargs)

    monkeypatch.setattr(extractor.trafilatura, "extract", spy_extract)
    body = " ".join(
        ["Independent writing thrives when readers take their time with careful paragraphs."] * 12
    )
    result = extractor.extract_article_from_html(
        f"<html><body><article><p>{body}</p></article></body></html>",
        "https://example.org/comments",
    )
    assert result["blocks"]
    assert captured.get("include_comments") is False

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        soup = extractor._parse_html(
            '<?xml version="1.0" encoding="UTF-8"?><p>Hello XML prefixed fragment.</p>'
        )
    assert not any(issubclass(item.category, XMLParsedAsHTMLWarning) for item in caught)
    assert "Hello XML prefixed fragment." in soup.get_text()


def test_layout_table_preserves_headings_paragraphs_and_captioned_tables():
    fixture = """
    <table><tr><td>
      <h2>Roden</h2>
      <h3>Eternal October Summer</h3>
      <h4># Archive of Walks</h4>
      <p>I was looking to organize all my GPS data from all my walks since 2013, which is about when I started recording walks in earnest.</p>
      <p>Well, heck, if they are in a folder, maybe we can make an interface for a walk archive of sorts and keep reading.</p>
      <h4># Read Good Things</h4>
      <p>The mantra you should be repeating to yourself daily is reading good things carefully and slowly without noise.</p>
      <table>
        <caption>Sample table</caption>
        <tr><th>Year</th><th>Walk</th></tr>
        <tr><td>2013</td><td>Nakasendo</td></tr>
      </table>
      <h4># Dig, Dug, Dads</h4>
      <p>Digger is great, it is a great film and this final paragraph has enough words to stand on its own.</p>
    </td></tr></table>
    """
    blocks, _ = extractor.html_to_blocks(fixture)
    headings = [block for block in blocks if block["type"] == "heading"]
    assert len(headings) == 5
    paragraph_texts = [block.get("text", "") for block in blocks if block["type"] == "paragraph"]
    assert any("I was looking to organize" in text for text in paragraph_texts)
    assert any("Sample table" in text and "2013 | Nakasendo" in text for text in paragraph_texts)
    assert len(blocks) > 1

    clean = extractor.sanitize_html(
        "<table><caption>Quarterly totals</caption><tr><td>10</td><td>20</td></tr></table>"
    )
    assert "<caption>Quarterly totals</caption>" in clean
    extracted = extractor.extract_article_from_html(
        f"<html><body><article>{fixture}</article></body></html>",
        "https://craigmod.com/roden/119/",
    )
    assert sum(1 for block in extracted["blocks"] if block["type"] == "heading") == 5
    assert any("Sample table" in block.get("text", "") for block in extracted["blocks"])

    simple = extractor.extract_article_from_html(
        "<html><body><article>"
        "<table><caption>Quarterly totals</caption>"
        "<tr><th>Year</th><th>Total</th></tr>"
        "<tr><td>2025</td><td>10</td></tr><tr><td>2026</td><td>20</td></tr></table>"
        "<p>" + ("Careful article prose about open publishing and slow reading. " * 8) + "</p>"
        "</article></body></html>",
        "https://example.org/captioned-table",
    )
    assert "<caption>Quarterly totals</caption>" in simple["readerHtml"]
    assert any(
        "Quarterly totals" in block.get("text", "") and "2025 | 10" in block.get("text", "")
        for block in simple["blocks"]
    )
