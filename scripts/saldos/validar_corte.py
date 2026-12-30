"""Valida el corte de inventario por razón social (formato del 15/12/2026). No escribe en la base.

Uso:
  python scripts/saldos/validar_corte.py --antigua CORTE.xlsx [--nueva GROUP.xlsx] [--salida filas.json]

--antigua: hoja «Inventario …» con secciones; columnas Código, Referencia, Lote, Vencimiento,
           Posición de rack, Cantidad, …, Observación. Todo va a INFINITY BRANDS SAS, incluidas las
           filas «dar de baja» (decisión de Sofía, 23/12/2026); solo las etiquetas Calm Teddys se omiten.
--nueva:   hoja «Inventario» de Infinity Brands Group (Código, Referencia, Lote, Vencimiento, Saldo
           inicial, Entradas, Salidas, Stock actual). Solo se toman filas con stock.

Cada fila sale con empresa, lote del proveedor y lote interno (lots.lpn es único en toda la base: si un
mismo lote aparece en varios productos o empresas, el interno lleva el código del producto).
Sale con código 1 si hay errores que impiden cargar.
"""
import argparse, collections, datetime as dt, json, pathlib, re, sys
import openpyxl

# Cantidades confirmadas por Sofía el 23/12/2026 (reemplazan las de la hoja).
CORRECCIONES = {'00009-ETVM60': 790, '000293-ETLBRES': 1298, '00284-SEP': 0, '000-34FLB': 8735}
OMITIR = {'00013-ETCT60'}  # etiquetas Calm Teddys: baja por no conformidad
SIN_LOTE = {'', 'NA', 'N/A', '—', '-', 'NONE'}
RACK = re.compile(r'^[A-D]-\d{2}$')


def texto(v):
    return str(v).strip() if v is not None else ''


def fecha(v):
    return v.date() if isinstance(v, dt.datetime) else None


def hoja(libro, prefijo):
    for nombre in libro.sheetnames:
        if nombre.lower().startswith((prefijo, 'saldos')):
            return libro[nombre]
    return None


def leer_antigua(libro, errores, avisos, correcciones=True):
    s = hoja(libro, 'inventario')
    if s is None:
        errores.append('Antigua: no hay hoja «Inventario…»'); return []
    filas = []
    for i, r in enumerate(s.iter_rows(values_only=True), 1):
        r = list(r) + [None] * 9
        codigo, ref = re.sub(r'-\s+', '-', texto(r[0])), texto(r[1])
        if not codigo or codigo == 'Código' or not ref or ref == 'Subtotal' or r[5] is None and not r[2]:
            continue
        if codigo in OMITIR:
            continue
        cant = r[5]
        if cant is None:
            avisos.append(f'Antigua fila {i} {codigo}: sin cantidad; no se carga'); continue
        if not isinstance(cant, (int, float)):
            errores.append(f'Antigua fila {i} {codigo}: cantidad «{cant}» no numérica'); continue
        posiciones = [p.strip() for p in texto(r[4]).split(',') if p.strip()]
        filas.append(dict(fila=i, empresa='ANTIGUA', codigo=codigo, referencia=ref,
                          lote=texto(r[2]), vencimiento=fecha(r[3]), posiciones=posiciones,
                          cantidad=float(cant), observacion=texto(r[8])))
    # Correcciones confirmadas: deben caer en una sola fila por código.
    # Solo para el corte del 15/12: los cortes posteriores ya traen las cantidades buenas.
    for codigo, valor in (CORRECCIONES.items() if correcciones and '15-12' in s.title else ()):
        coinciden = [f for f in filas if f['codigo'] == codigo]
        if len(coinciden) != 1:
            avisos.append(f'Corrección {codigo}: {len(coinciden)} filas en la hoja; no se aplicó'); continue
        if coinciden[0]['cantidad'] != valor:
            avisos.append(f'{codigo}: {coinciden[0]["cantidad"]:g} → {valor} (confirmado por Sofía)')
            coinciden[0]['cantidad'] = float(valor)
    return filas


def leer_nueva(libro, errores):
    s = hoja(libro, 'inventario')
    if s is None:
        errores.append('Nueva: no hay hoja «Inventario»'); return []
    filas = []
    formato_corte = any(texto(c.value).startswith('Cantidad') for fila in s.iter_rows(max_row=8) for c in fila)
    if formato_corte:  # mismo formato que la antigua (corte del 30/12 en adelante)
        return [dict(f, empresa='NUEVA') for f in leer_antigua(libro, errores, [], correcciones=False)]
    for i, r in enumerate(s.iter_rows(values_only=True), 1):
        r = list(r) + [None] * 8
        codigo, stock = texto(r[0]), r[7]
        if not codigo or codigo == 'Código' or not isinstance(stock, (int, float)) or not stock:
            continue
        ini, ent, sal = (x if isinstance(x, (int, float)) else 0 for x in r[4:7])
        if abs(ini + ent - sal - stock) > 0.01:
            errores.append(f'Nueva fila {i} {codigo}: stock {stock:g} y la fila da {ini + ent - sal:g}')
        filas.append(dict(fila=i, empresa='NUEVA', codigo=codigo, referencia=texto(r[1]), lote=texto(r[2]),
                          vencimiento=fecha(r[3]), posiciones=[], cantidad=float(stock), observacion=''))
    return filas


def validar(filas, errores, avisos):
    productos_por_lote = collections.defaultdict(set)
    for f in filas:
        if f['lote'].upper() not in SIN_LOTE:
            productos_por_lote[f['lote']].add((f['empresa'], f['codigo']))
    listas, vistos = [], {}
    for f in filas:
        e = lambda m: errores.append(f'{f["empresa"].title()} fila {f["fila"]} {f["codigo"]}: {m}')
        if f['cantidad'] < 0:
            e('cantidad negativa'); continue
        if f['cantidad'] == 0:
            continue
        if 'por asignar' in f['referencia'].lower():
            e('código por asignar'); continue
        if ' ' in f['codigo']:
            avisos.append(f'{f["codigo"]}: el código tiene un espacio; confirmar que así está en SIIGO')
        tiene_lote = f['lote'].upper() not in SIN_LOTE
        es_producto = bool(re.search(r'-(MP|PT)|^\d+-ASH|NAPS|^D[A-Z]{2,3}-', f['codigo']))
        if es_producto and not tiene_lote:
            e('producto o materia prima sin lote'); continue
        if es_producto and not f['vencimiento']:
            e(f'lote {f["lote"]} sin vencimiento'); continue
        if re.search(r'no conforme|baja', f['observacion'], re.I):
            avisos.append(f'{f["codigo"]} lote {f["lote"]}: «{f["observacion"]}» — se carga bloqueado, no disponible')
        if f['vencimiento'] and f['vencimiento'] < dt.date.today():
            avisos.append(f'{f["codigo"]} lote {f["lote"]}: vencido ({f["vencimiento"]})')
        posicion = f['posiciones'][0] if f['posiciones'] else None
        if len(f['posiciones']) > 1:
            avisos.append(f'{f["codigo"]}: {len(f["posiciones"])} posiciones, se carga todo en {posicion}')
        if posicion and not RACK.match(posicion):
            avisos.append(f'{f["codigo"]}: posición «{posicion}» no es de rack; asignar ubicación al cargar')
            posicion = None
        interno = None
        if tiene_lote:
            interno = f['lote'] if len(productos_por_lote[f['lote']]) == 1 else f'{f["lote"]}-{f["codigo"]}'
            if f['empresa'] == 'NUEVA' and len({emp for emp, _ in productos_por_lote[f['lote']]}) > 1:
                interno = f'{interno}-N'
        clave = (f['empresa'], f['codigo'], interno, posicion)
        if clave in vistos:
            avisos.append(f'{f["codigo"]} lote {f["lote"]}: repetido en la misma posición (filas '
                          f'{vistos[clave]["fila"]} y {f["fila"]}); se suman')
            vistos[clave]['cantidad'] += f['cantidad']; continue
        fila = dict(empresa=f['empresa'], codigo=f['codigo'], lote_proveedor=f['lote'] if tiene_lote else None,
                    lote=interno, vencimiento=f['vencimiento'].isoformat() if f['vencimiento'] else None,
                    ubicacion=posicion, cantidad=f['cantidad'], fila=f['fila'],
                    estado='CUARENTENA' if re.search(r'no conforme|baja', f['observacion'], re.I) else 'DISPONIBLE')
        vistos[clave] = fila
        listas.append(fila)
    return listas


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--antigua', required=True); p.add_argument('--nueva'); p.add_argument('--salida')
    a = p.parse_args()
    errores, avisos = [], []
    filas = leer_antigua(openpyxl.load_workbook(a.antigua, data_only=True), errores, avisos)
    if a.nueva:
        filas += leer_nueva(openpyxl.load_workbook(a.nueva, data_only=True), errores)
    listas = validar(filas, errores, avisos)
    for titulo, lista in (('ERRORES', errores), ('AVISOS', avisos)):
        print(f'{titulo}: {len(lista)}')
        for x in lista: print('  -', x)
    tot = collections.Counter()
    for f in listas: tot[f['empresa']] += f['cantidad']
    print(f'Filas listas: {len(listas)} | ' + ', '.join(f'{k}: {v:,.0f}' for k, v in sorted(tot.items())))
    if a.salida and not errores:
        pathlib.Path(a.salida).write_text(json.dumps(listas, ensure_ascii=False, indent=1), encoding='utf-8')
    return 1 if errores else 0


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
