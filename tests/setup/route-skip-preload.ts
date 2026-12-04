/**
 * bun test preload: keep the usage-routing hooks quiet in tests. Inside a T3
 * Code session they would otherwise write under the real `~/.cache` and start
 * a background usage read. Tests of the routing note pass their own env.
 */
process.env.HARNERY_ROUTE_SKIP = "1";
