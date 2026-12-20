# AI Power Ranking

**Version**: 0.4.0
**Framework**: Next.js 15 (App Router)
**Status**: Production

---

## Overview

AI Power Ranking is a comprehensive web application that ranks and tracks AI tools and technologies. The platform provides:

- **Rankings System**: Comprehensive AI tool evaluation and scoring with monthly algorithm updates
- **News & Articles**: AI industry news, analysis, and market insights
- **Multi-language Support**: Internationalized content delivery
- **Authentication**: Secure user management via Clerk
- **Database**: PostgreSQL with Drizzle ORM for type-safe operations

---

## Quick Start

### Prerequisites

- Node.js 18+
- PostgreSQL database
- npm or yarn

### Installation

```bash
# Clone the repository
git clone <repository-url>
cd aipowerranking

# Install dependencies
npm install

# Set up environment variables
cp .env.example .env.local
# Edit .env.local with your credentials

# Run database migrations
npm run db:migrate

# Start development server
npm run dev
```

Visit `http://localhost:3007` to see the application.

---

## Development

### Available Commands

```bash
npm run dev          # Start development server
npm run build        # Production build
npm run start        # Start production server
npm run lint         # Run ESLint
npm run type-check   # TypeScript type checking
npm test             # Run test suite
npm run db:push      # Push schema changes
npm run db:studio    # Open Drizzle Studio
```

### Project Structure

```
aipowerranking/
├── app/[lang]/      # Next.js App Router pages (internationalized)
├── components/      # React components
├── lib/             # Core business logic and utilities
├── docs/            # Complete documentation
├── tests/           # Test suites
└── scripts/         # Database migrations and utilities
```

### Key Technologies

- **Framework**: Next.js 14 with App Router
- **Language**: TypeScript
- **Database**: PostgreSQL with Drizzle ORM
- **Authentication**: Clerk
- **Deployment**: Vercel
- **Styling**: Tailwind CSS

---

## Documentation

📖 **[Complete Documentation Index](docs/README.md)** - Start here for all documentation

### Quick Links

- **[Contributing Guide](docs/development/CONTRIBUTING.md)** - Setup and development guidelines
- **[Deployment Checklist](docs/deployment/DEPLOYMENT-CHECKLIST.md)** - Pre-deployment verification
- **[Authentication Config](docs/reference/AUTHENTICATION-CONFIG.md)** - Clerk setup
- **[Project Organization](docs/reference/PROJECT_ORGANIZATION.md)** - File structure standards
- **[CLAUDE.md](CLAUDE.md)** - AI assistant project guide

---

## Features

### Rankings System
- Monthly algorithm updates with detailed scoring
- Comprehensive AI tool evaluation across multiple criteria
- Historical tracking and trend analysis
- Category-based organization

### News & Analysis
- AI industry news and updates
- Automated AI news ingestion with Tavily search
- Monthly "State of Agentic Coding" reports
- Market insights and analysis
- State of the Union reports
- Expert commentary and perspectives

### Multi-language Support
- Internationalized routing via `[lang]` parameter
- Dictionary-based translations
- Language-specific content delivery

### Semantic API (v1)
A versioned, self-describing read API for agents and other callers. It runs beside the
conventional APIs (`/api/rankings`, `/api/rankings/current`, `/api/rankings/trending`,
`/api/tools`, `/api/tools/{slug}/json`), which are unchanged. Both read the same stored
rows; neither calls the other over HTTP. Anonymous, `GET` only, locale-free.

- **Discovery:** `GET /api/semantic` lists the versions. `GET /api/semantic/v1` is the
  catalogue, generated from one registry (`lib/semantic/registry.ts`): each operation's
  name, version, method, URL template, and input and output JSON Schemas.
- **Operations** (under `/api/semantic/v1`):

  | Operation | Route | Answers |
  |---|---|---|
  | `get_current_board` | `GET /lists/{list}/board{?open}` | Site rows, exact entries, snapshot and header. Use open=1 for open-weight models |
  | `get_trends` | `GET /lists/{list}/trends{?months}` | Top ten history with source periods |
  | `list_tools`, `recent_tools` | `GET /directory`, `GET /directory/recent{?days}` | Directory and recent changes |
  | `get_tool_profile`, `get_tool_details` | `GET /tools/{slug}/profile`, `GET /tools/{slug}/details` | Standing and alternatives, display metrics and news |
  | `list_news`, `recent_news`, `get_article` | `GET /news{?limit,offset}`, `GET /news/recent{?days,limit}`, `GET /news/{slug}/article` | Feed and article views |
  | `get_updates`, `get_summary`, `get_editorial` | `GET /updates{?days}`, `GET /updates/summary`, `GET /editorial` | Combined updates, summary and editorial |
  | `list_boards` | `GET /lists` | The lists (harness, model, productivity): rules, visibility, current snapshot |
  | `find_tool` | `GET /tools{?name,slug,toolId,list,cursor,limit}` | A tool's stable `toolId`; every match, `ambiguous: true` when more than one |
  | `list_snapshots` | `GET /lists/{list}/snapshots{?period,cursor,limit}` | A list's published snapshots, newest first |
  | `get_current_snapshot` | `GET /lists/{list}/snapshots/current` | The current snapshot; carry its id through later calls |
  | `list_entries` | `GET /snapshots/{id}/entries{?cursor,limit}` | One snapshot's board, in board order |
  | `get_entry` | `GET /snapshots/{id}/entries/{toolId}` | One entry with peers, ties and stored factors |
  | `get_method` | `GET /snapshots/{id}/method` | The snapshot's profile weights, scale, tier scheme, tie rule |
  | `compare_rank` | `GET /changes{?list,toolId,from,to}` (all four required) | One tool across two snapshots |
  | `get_evidence` | `GET /changes/{changeId}/evidence` | The peers that explain the rank change, checked |

- **Score vs rank:** `score` is the tool's own stored value (0-100, exact). `rank` is its
  place on the board (1 = best) and depends on every peer. `rank` is the board the site
  shows (current visibility rules, renumbered); `publishedRank` is the stored rank.
  `scoreDelta = to.score - from.score`; `placesGained = from.rank - to.rank` (positive =
  moved up). A score can rise while the rank falls; `get_evidence` lists who joined or
  left the set of tools ranked above, and `placesGained = leftAhead - joinedAhead`.
- **Ties:** `ties[]` lists entries with an identical stored score. Published order is
  kept. The tie rule is inferred from the algorithm version
  (`source: "inferred_from_algorithm_version"`); no tie-breaker is claimed for a pair.
- **Missing vs zero:** a stored factor of 0 is `{status: "stored", value: 0}`; an absent
  factor is `{status: "missing", value: null, reason: "not_in_snapshot"}`. Nothing is
  coerced or derived. Factor history is private, so `factorHistory` is `"unavailable"`.
- **Incompatible comparisons:** another algorithm version gives `methodChanged: true` and
  `scoreDelta: null`, with rank movement still given. Another list gives
  `status: "list_changed"` with no deltas. A tool on one side only is `new_entrant` or
  `dropped` with null movement. The same snapshot twice is 400 `same_snapshot`.
- **Snapshots:** a snapshot id is the published row's id. A republish of a period
  replaces it; the old id answers 404 `snapshot_not_found` with `supersedes: null`.
- **Errors and caching:** `{error: {code, message, details?}}` with 400/404/409/500/503.
  A failed evidence check is 500 `evidence_inconsistent` with no explanation. Collections
  return `items` and `nextCursor`; a cursor is bound to its snapshot and query.
- **Caching (#573):** every error response is `Cache-Control: no-store`, so a failed read is
  never kept by a cache. A success is `no-store` too, except for the reads that wrap a
  conventional route (`list_tools`, `get_tool_details`, `recent_tools`, `list_news`,
  `recent_news`, `get_updates`, `get_editorial`, `get_trends`; `wraps` in the registry). They
  send the wrapped route's own `Cache-Control` for the same request, plus its
  `CDN-Cache-Control`, `Vercel-CDN-Cache-Control` and `Vary` when it sets them, read from the
  wrapped response so the two cannot drift. A wrapped route that sends none, or `no-store`
  (a degraded What's New feed, an empty trending history), gives `no-store`. A caller's query
  string selects its own cache entry. Snapshot and ranking operations (`get_current_board`,
  `list_boards`, `find_tool`, `list_snapshots`, `get_current_snapshot`, `list_entries`,
  `get_entry`, `get_method`, `compare_rank`, `get_evidence`) and `get_tool_profile`,
  `get_article`, `get_summary` stay `no-store`: the edge cannot be purged on publish, and a
  snapshot id can disappear on republish.

### Authentication
- Secure user authentication via Clerk
- Protected routes and API endpoints
- Admin dashboard access control

---

## Deployment

The application is deployed on Vercel with continuous deployment from the main branch.

**Production URL**: [Your production URL]

See [Deployment Checklist](docs/deployment/DEPLOYMENT-CHECKLIST.md) for deployment procedures.

---

## Contributing

We welcome contributions! Please see our [Contributing Guide](docs/development/CONTRIBUTING.md) for:

- Development setup
- Code style guidelines
- Testing requirements
- Pull request process

---

## Testing

```bash
# Run all tests
npm test

# Run specific test suite
npm test -- rankings

# Run tests in watch mode
npm test -- --watch
```

See [Test Documentation](tests/README.md) for detailed testing guides.

---

## License

[Your License Here]

---

## Contact

**Developer**: Robert (Masa) Matsuoka
**Project**: AI Power Ranking
**Version**: 0.4.0

For issues and feature requests, please use the issue tracker.

---

## Acknowledgments

Built with Next.js, React, TypeScript, and deployed on Vercel.
