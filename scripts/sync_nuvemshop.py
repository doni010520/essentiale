"""
Sincroniza o catálogo (tabela products) com a loja pública da Nuvemshop.

Lê a listagem pública https://www.essentialefragrance.com.br/produtos/page/N/
(cada item traz data-variants com preço, estoque e disponibilidade) e atualiza,
para cada produto do banco que tem url_produto:
  - preco_centavos  (menor preço entre as variações visíveis)
  - estoque         (soma das variações; estoque infinito = 999)
  - ativo           (false se o produto sumiu da listagem = oculto/removido)
  - caracteristicas (linhas "Opções: ...", "Preço a partir de ..." e "Estoque no site: ...")
Produtos sem url_produto (cadastrados à mão) não são tocados.
Produtos novos no site que não existem no banco são só listados no relatório.

Uso:  python scripts/sync_nuvemshop.py            (aplica)
      python scripts/sync_nuvemshop.py --dry-run  (só mostra o que mudaria)
Env:  SUPABASE_URL (ou NEXT_PUBLIC_SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY
"""
import html
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

SITE = "https://www.essentialefragrance.com.br"
ORG_ID = "aaaaaaaa-0000-0000-0000-000000000001"
MIN_PRODUTOS_SITE = 100  # abaixo disso o site provavelmente falhou: não desativa nada
DRY = "--dry-run" in sys.argv

# .env.local (rodando local); no GitHub Actions vem das secrets
env_file = Path(__file__).parent.parent / ".env.local"
if env_file.exists():
    for line in env_file.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"'))

SB_URL = (os.environ.get("SUPABASE_URL") or os.environ["NEXT_PUBLIC_SUPABASE_URL"]).rstrip("/")
SB_KEY = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
UA = {"User-Agent": "Mozilla/5.0 (compatible; essentiale-catalog-sync)"}


def http(url, method="GET", body=None, headers=None):
    h = dict(UA)
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    for tentativa in range(3):
        try:
            req = urllib.request.Request(url, data=data, method=method, headers=h)
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, r.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return 404, ""
            if tentativa == 2:
                raise
        except Exception:
            if tentativa == 2:
                raise
        time.sleep(3)


def sb(path, method="GET", body=None, prefer=None):
    h = {"apikey": SB_KEY, "Authorization": f"Bearer {SB_KEY}", "Content-Type": "application/json"}
    if prefer:
        h["Prefer"] = prefer
    _, txt = http(f"{SB_URL}/rest/v1/{path}", method, body, h)
    return json.loads(txt) if txt else None


def slug_de(url):
    m = re.search(r"/produtos/([^/?#]+)", url or "")
    return m.group(1) if m else None


def brl(centavos):
    return f"R$ {centavos // 100},{centavos % 100:02d}"


# ── 1. Lê a listagem pública ────────────────────────────────────────────────
site = {}  # slug -> {"nome", "variantes": [...]}
for page in range(1, 60):
    status, s = http(f"{SITE}/produtos/page/{page}/")
    if status == 404 or not s:
        break
    itens = s.split('class="js-item-product')[1:]
    if not itens:
        break
    novos = 0
    for it in itens:
        mv = re.search(r'data-variants="([^"]*)"', it)
        ml = re.search(r'href="' + re.escape(SITE) + r'/produtos/([^"/?#]+)/?(?:\?[^"]*)?"', it)
        if not mv or not ml:
            continue
        slug = ml.group(1)
        mn = re.search(r'class="js-item-name[^"]*"[^>]*>\s*([^<]+?)\s*<', it)
        if slug not in site:
            novos += 1
        site[slug] = {
            "nome": html.unescape(mn.group(1)) if mn else slug,
            "variantes": [v for v in json.loads(html.unescape(mv.group(1))) if v.get("is_visible", True)],
        }
    if novos == 0:
        break  # página repetida = acabou

print(f"Site: {len(site)} produtos na listagem pública")
if len(site) < MIN_PRODUTOS_SITE:
    print(f"ABORTADO: menos de {MIN_PRODUTOS_SITE} produtos lidos do site (falha de leitura?). Nada alterado.")
    sys.exit(1)

# ── 2. Compara com o banco ──────────────────────────────────────────────────
produtos = sb(f"products?organization_id=eq.{ORG_ID}&select=id,nome,url_produto,preco_centavos,estoque,ativo,caracteristicas&limit=2000")
GERENCIADAS = ("Opções:", "Preço a partir de", "Estoque no site:")
mudou, desativados, reativados = [], [], []
slugs_banco = set()

for p in produtos:
    slug = slug_de(p.get("url_produto"))
    if not slug:
        continue
    slugs_banco.add(slug)
    novo = {}
    info = site.get(slug)

    if info is None:
        if p["ativo"]:
            novo["ativo"] = False
            desativados.append(p["nome"])
    else:
        vs = info["variantes"]
        if not vs:
            continue
        precos = [int(v["price_number_raw"]) for v in vs if v.get("price_number_raw") is not None]
        preco = min(precos) if precos else p["preco_centavos"]
        estoques = [v.get("stock") for v in vs]
        estoque = 999 if any(e is None for e in estoques) else sum(max(0, int(e)) for e in estoques)

        linhas = []
        tem_opcoes = any(v.get("option0") for v in vs)
        varia_preco = len(set(precos)) > 1
        if tem_opcoes:
            ops = []
            for v in vs:
                nome_op = " / ".join(o for o in (v.get("option0"), v.get("option1"), v.get("option2")) if o)
                if varia_preco:
                    nome_op += f" — {brl(int(v['price_number_raw']))}"
                if not v.get("available", True):
                    nome_op += " (sem estoque no site)"
                ops.append(nome_op)
            linhas.append("Opções: " + "; ".join(ops))
        if varia_preco:
            linhas.append(f"Preço a partir de {brl(preco)}")
        if all(not v.get("available", True) for v in vs):
            linhas.append("Estoque no site: esgotado no site (a equipe confirma se tem pronta entrega)")

        antigas = [c for c in (p.get("caracteristicas") or []) if not str(c).startswith(GERENCIADAS)]
        carac = antigas + linhas

        if preco != p["preco_centavos"]:
            novo["preco_centavos"] = preco
        if estoque != p["estoque"]:
            novo["estoque"] = estoque
        if carac != (p.get("caracteristicas") or []):
            novo["caracteristicas"] = carac
        if not p["ativo"]:
            novo["ativo"] = True
            reativados.append(p["nome"])

    if novo:
        mudou.append((p, novo))

so_no_site = sorted(set(site) - slugs_banco)

# ── 3. Aplica ───────────────────────────────────────────────────────────────
for p, novo in mudou:
    resumo = {k: (v if k != "caracteristicas" else [c for c in v if str(c).startswith(GERENCIADAS)]) for k, v in novo.items()}
    print(f"- {p['nome']}: {json.dumps(resumo, ensure_ascii=False)}")
    if not DRY:
        sb(f"products?id=eq.{p['id']}", "PATCH", novo, prefer="return=minimal")

print(f"\n{'[SIMULAÇÃO] ' if DRY else ''}{len(mudou)} produtos atualizados")
if desativados:
    print("Desativados (sumiram do site): " + "; ".join(desativados))
if reativados:
    print("Reativados (voltaram ao site): " + "; ".join(reativados))
if so_no_site:
    print("No site e FORA do banco (cadastrar): " + "; ".join(f"{site[s]['nome']} ({s})" for s in so_no_site))

if not DRY:
    sb("app_logs", "POST", {
        "level": "info",
        "source": "catalog-sync",
        "message": f"Sync Nuvemshop: {len(mudou)} atualizados, {len(desativados)} desativados, {len(so_no_site)} novos no site",
        "meta": {"desativados": desativados, "reativados": reativados, "novos_no_site": so_no_site},
    }, prefer="return=minimal")
