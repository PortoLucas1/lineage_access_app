import type { Application } from 'express';
import {
  getAsset,
  getGrantsForAsset,
  getKpis,
  getLineageNeighborhood,
  getColumnLineage,
  listAssets,
} from '../db/queries/index.js';
import type { AppDb } from '../db/index.js';
import {
  getUcAsset,
  getUcColumnLineage,
  getUcKpis,
  getUcLineageNeighborhood,
  isUcFullName,
  listUcAssets,
} from '../uc/lineage.js';
import { getUcGrantComparison } from '../uc/permissions.js';
import { getBiAssetGrants, getCachedBiAsset, isBiAssetId } from '../uc/bi-consumers.js';

/**
 * Lineage & Access read routes — drive the Lineage Explorer page.
 *   GET /api/assets                 — asset catalog (search/type filter)
 *   GET /api/assets/:id             — one asset's metadata
 *   GET /api/assets/:id/grants      — access panel for an asset
 *   GET /api/lineage/:id            — lineage neighborhood (graph) for a seed
 *   GET /api/lineage/:id/kpis       — KPI strip for a seed asset's sub-graph
 */

function strParam(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function intParam(v: unknown, fallback: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * `db` is null when Lakebase is not bound (LAKEBASE_ENABLED !== 'true'). In that
 * mode every UC-named asset is served live from Unity Catalog, and anything that
 * only exists in the Lakebase mirror returns an empty result instead of a 500.
 */
export function registerLineageRoutes(app: Application, deps: { db: AppDb | null }): void {
  const { db } = deps;

  app.get('/api/assets', async (req, res) => {
    const opts = {
      search: strParam(req.query.search),
      type: strParam(req.query.type),
      limit: intParam(req.query.limit, 500, 2000),
    };
    const rows = db ? await listAssets(db, opts) : await listUcAssets(req, opts);
    res.json(rows);
  });

  app.get('/api/assets/:id', async (req, res) => {
    const row = isBiAssetId(req.params.id)
      ? getCachedBiAsset(req.params.id)
      : isUcFullName(req.params.id)
        ? await getUcAsset(req, req.params.id)
        : db ? await getAsset(db, req.params.id) : null;
    if (!row) {
      res.status(404).json({ error: 'asset not found' });
      return;
    }
    res.json(row);
  });

  app.get('/api/assets/:id/grants', async (req, res) => {
    try {
      if (isBiAssetId(req.params.id)) {
        res.json(await getBiAssetGrants(req, req.params.id));
        return;
      }
      const rows = isUcFullName(req.params.id)
        ? await getUcGrantComparison(req, req.params.id)
        : db ? await getGrantsForAsset(db, req.params.id) : [];
      res.json(rows);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[lineage] grants lookup failed for ${req.params.id}: ${message}`);
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/lineage/:id', async (req, res) => {
    const hops = intParam(req.query.hops, 2, 4);
    const graph = isUcFullName(req.params.id)
      ? await getUcLineageNeighborhood(req, req.params.id, hops)
      : db
        ? await getLineageNeighborhood(db, req.params.id, hops)
        : { seed: null, assets: [], edges: [] };
    res.json(graph);
  });

  app.get('/api/lineage/:id/kpis', async (req, res) => {
    const kpis = isUcFullName(req.params.id)
      ? await getUcKpis(req, req.params.id)
      : db
        ? await getKpis(db, req.params.id)
        : { governedAssets: 0, newEdges30d: 0, piiPrincipals: 0 };
    res.json(kpis);
  });

  // Column-level lineage for any governed object — the graph expansion payload.
  app.get('/api/assets/:id/columns', async (req, res) => {
    if (isBiAssetId(req.params.id)) {
      res.json({ assetId: req.params.id, columns: [], edges: [], neighborColumns: [] });
      return;
    }
    const cl = isUcFullName(req.params.id)
      ? await getUcColumnLineage(req, req.params.id)
      : db
        ? await getColumnLineage(db, req.params.id)
        : { assetId: req.params.id, columns: [], edges: [], neighborColumns: [] };
    res.json(cl);
  });
}
