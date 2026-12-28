#!/usr/bin/env python3
"""Generate sitemap.xml, llms.txt and llms-full.txt for store.primeasset.company.

Single source of truth: this repository (branch master).
- Indexable pages are derived from the HTML files themselves: a page is
  indexable only when its canonical URL is itself, it is not noindex,
  it is not a redirect source in vercel.json, and it is not in EXCLUDE.
- Product names/prices/categories come from products.json (77 products).
  Prices are never invented here; the preflight asserts that every
  product page's static Product schema price equals products.json.
- lastmod/priority/order live in scripts/seo-lastmod.json. Update an
  entry only when that page's content or price actually changes;
  never bulk-bump dates. A new indexable page missing from the
  manifest fails the run so a human sets its real date.

Usage: python3 scripts/generate-seo.py [--check]
"""
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = "https://store.primeasset.company"
EXCLUDE = {"/checkout"}  # transactional, noindex via header+meta


def read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as fh:
        return fh.read()


def slug_of(fname):
    return "/" if fname == "index.html" else "/" + fname[:-5]


def url_of(slug):
    return BASE + "/" if slug == "/" else BASE + slug


def indexable_pages():
    redirects = {r["source"] for r in json.loads(read("vercel.json"))["redirects"] if not r.get("has")}  # host redirects (vercel.app) do not deindex canonical pages
    pages = {}
    for fname in sorted(os.listdir(ROOT)):
        if not fname.endswith(".html"):
            continue
        slug = slug_of(fname)
        if slug in EXCLUDE or slug in redirects:
            continue
        html = read(fname)
        can = re.search(r'rel="canonical"[^>]*href="([^"]+)"', html) or re.search(
            r'href="([^"]+)"[^>]*rel="canonical"', html
        )
        robots = re.search(r'name="robots" content="([^"]+)"', html)
        if not can or can.group(1) != url_of(slug):
            continue
        if robots and "noindex" in robots.group(1):
            continue
        title = re.search(r"<title>([^<]+)</title>", html)
        desc = re.search(r'name="description" content="([^"]+)"', html)
        pages[slug] = {
            "file": fname,
            "title": title.group(1).strip() if title else slug,
            "desc": desc.group(1).strip() if desc else "",
        }
    return pages


def main():
    check = "--check" in sys.argv
    pages = indexable_pages()
    manifest = json.loads(read("scripts/seo-lastmod.json"))
    order = manifest["_order"]
    entries = manifest["pages"]
    products = json.loads(read("products.json"))

    missing = [s for s in pages if s not in entries]
    stale = [s for s in entries if s not in pages]
    if missing or stale:
        sys.exit(f"seo-lastmod.json out of sync. missing={missing} stale={stale}")
    ordered = [s for s in order if s in pages] + [s for s in pages if s not in order]

    # Preflight: product count + static schema price == products.json price.
    assert len(products) == 77, f"products.json has {len(products)}, expected 77"
    for p in products:
        slug = f"/product-{p['id']}"
        assert slug in pages, f"{slug} not indexable"
        m = re.search(r'static-product-jsonld">(.*?)</script>', read(pages[slug]["file"]), re.S)
        assert m, f"{slug} has no static Product schema"
        schema = json.loads(m.group(1))
        assert schema["offers"]["price"] == p["price"], (
            f"{slug} schema price {schema['offers']['price']} != products.json {p['price']}"
        )
        assert schema["offers"]["priceCurrency"] == "EGP"

    sitemap = ['<?xml version="1.0" encoding="UTF-8"?>',
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for slug in ordered:
        e = entries[slug]
        sitemap.append(
            f"<url><loc>{url_of(slug)}</loc><lastmod>{e['lastmod']}</lastmod>"
            f"<priority>{e['priority']}</priority></url>"
        )
    sitemap.append("</urlset>")
    sitemap_txt = "\n".join(sitemap) + "\n"

    def line(slug):
        p = pages[slug]
        desc = p["desc"]
        if len(desc) > 220:
            desc = desc[:217].rsplit(" ", 1)[0] + "…"
        return f"- [{p['title']}] ({url_of(slug)})".replace("] (", "](") + (
            f": {desc}" if desc else ""
        )

    cats = [s for s in ordered if s.startswith(("/category-", "/brand-"))]
    prod_slugs = {f"/product-{p['id']}" for p in products}
    main_pages = [s for s in ordered if s not in cats and s not in prod_slugs]
    intro = pages["/"]["desc"]

    llms = [
        "# أبو الجوخ 1925",
        "",
        f"> {intro}",
        "",
        "متجر مصري لبيع الدراجات (العجل) أونلاين: عجل أطفال وكبار، دراجات جبلية وسباق وهجين ومدينة وكهربائية، مع إمكانية التقسيط والشحن داخل مصر والدفع عند الاستلام. العنوان: باب اللوق، القاهرة. الطلب من الموقع أو عبر واتساب. الأسعار بالجنيه المصري من كتالوج المتجر الحالي.",
        "",
        "## صفحات المتجر",
        "",
        *[line(s) for s in main_pages],
        "",
        "## فئات وبراندات",
        "",
        *[line(s) for s in cats],
        "",
        "## المنتجات",
        "",
    ]
    for p in products:
        llms.append(
            f"- [{p['name']}]({BASE}/product-{p['id']}): "
            f"{p['price']:,} ج.م — {p['category']}"
        )
    llms_txt = "\n".join(llms) + "\n"

    full = llms[:-len(products)] if products else llms
    full = full[:-1]  # drop trailing blank before product list
    full += ["", "## المنتجات بالتفصيل", ""]
    for p in products:
        full += [
            f"### {p['name']}",
            f"- السعر: {p['price']:,} ج.م",
            f"- الكود (SKU): {p.get('sku', '')}",
            f"- الفئة: {p['category']}",
            f"- الحالة: {'متوفر' if p.get('inStock', True) else 'غير متوفر'}",
            f"- الرابط: {BASE}/product-{p['id']}",
        ]
        if p.get("specs"):
            full.append(f"- المواصفات: {p['specs']}")
        full.append("")
    llms_full_txt = "\n".join(full).rstrip() + "\n"

    for name, txt in [("llms.txt", llms_txt), ("llms-full.txt", llms_full_txt)]:
        assert "vercel.app" not in txt, f"{name} references vercel.app"
        assert "/checkout" not in txt and "/track-order" not in txt, f"{name} lists transactional pages"
        for slug in ordered:
            assert url_of(slug) in txt, f"{name} missing {slug}"

    print(f"indexable={len(pages)} products={len(products)} "
          f"sitemap_urls={len(ordered)} llms_bytes={len(llms_txt.encode())}")
    if check:
        for name, txt in [("sitemap.xml", sitemap_txt), ("llms.txt", llms_txt),
                          ("llms-full.txt", llms_full_txt)]:
            state = "in-sync" if read(name) == txt else "OUT-OF-SYNC"
            print(f"{name}: {state}")
        return
    for name, txt in [("sitemap.xml", sitemap_txt), ("llms.txt", llms_txt),
                      ("llms-full.txt", llms_full_txt)]:
        with open(os.path.join(ROOT, name), "w", encoding="utf-8") as fh:
            fh.write(txt)
        print(f"wrote {name}")


if __name__ == "__main__":
    main()
