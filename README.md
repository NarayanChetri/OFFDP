# OFFDP — Offline-First Field Data Platform (Digital Census 2026)

**Authors:** Reetik Sil, Narayan Chetri, Dipankar Das  
**Programme:** Master of Computer Applications (MCA), Tezpur University  
**Package / Version:** `com.offdp.app` • `v1.0.0` (Expo SDK 58 / React Native 0.88.1 / TypeScript)

---

## Overview

**OFFDP** is an offline-first Android/cross-platform mobile application built for **Digital Census 2026**. Field and rural census surveys frequently fail when cellular connectivity is unavailable or unstable. OFFDP solves this by persisting every survey, GPS coordinate, geo-tagged photo, and authentication state locally on the device first—allowing field workers to sign in and collect household data with zero internet, then automatically synchronizing with **Supabase** once connectivity returns for supervisor review.

```mermaid
flowchart LR
    A["Field Worker<br/>(Device - Offline Ready)"] -->|"1. Save Form, GPS, Photo"| B["Local Store<br/>(AsyncStorage + Sync Queue)"]
    B -->|"2. NetInfo Reconnect / 15s Sync"| C["Supabase Cloud<br/>(field_records & app_users)"]
    C -->|"3. Pull Records"| D["Supervisor<br/>(Review / Approve / Reject / Edit)"]
```

---

## Tech Stack

| Layer | Technology | Purpose |
|---|---|---|
| **Mobile Framework** | React Native (`0.88.1`), Expo (`~58.0.22`), TypeScript | Cross-platform mobile UI, strong typing (`src/types/index.ts`), and cloud `.apk` builds via EAS |
| **Local Persistence** | `@react-native-async-storage/async-storage` | Instant, non-blocking storage for records, drafts, sync queue, settings, and cached credentials |
| **Connectivity** | `@react-native-community/netinfo` | Real-time network & Wi-Fi detection, live Online/Offline header badge, and auto-sync triggers |
| **Cloud Backend** | Supabase (`@supabase/supabase-js`) | Managed PostgreSQL + REST backend for `field_records` and `app_users` |
| **Device Hardware** | `expo-location`, `expo-image-picker` | GPS latitude/longitude/accuracy capture and camera/gallery household photo attachment |
| **UI & Styling** | `expo-linear-gradient`, `@expo/vector-icons` | Custom theme (`src/constants/theme.ts`), modals, and animated drawer navigation |

---

## Architecture & Core Subsystems

### 1. Offline Storage & Sync Engine ([storageService.ts](src/services/storageService.ts), [syncService.ts](src/services/syncService.ts))

- **Local-First Persistence:** Saving drafts or submitting completed surveys writes immediately to `AsyncStorage` and never blocks on the network.
- **Persistent Delta Sync Queue:** Submissions and offline supervisor mutations (`CREATE`, `UPDATE`, `DELETE`) are queued in `@offdp_sync_queue_v6_clean` with `retryCount`, `lastAttempt`, and `errorReason` tracking.
- **Aadhaar De-duplication:** `normalizeAadhar()` strips formatting from 12-digit Aadhaar UIDs and rejects duplicate household submissions locally before saving.
- **Auto-Sync & Connectivity Controls:** `NetInfo` triggers `SyncService.executeSync()` on reconnect and on a 15-second background interval while online, respecting user toggles in **Synchronization & Queue** (*Background Sync* and *Wi-Fi Only*).
- **Versioning & Vector Clocks:** Each record maintains an incrementing `version` and per-user `vectorClock` across worker submissions and supervisor edits.

```mermaid
sequenceDiagram
    participant W as Field Worker
    participant AS as AsyncStorage (Device)
    participant Q as Sync Queue (Device)
    participant Net as NetInfo + 15s Timer
    participant Cloud as Supabase (field_records)

    W->>AS: 1. Submit Survey
    Note over AS: Validates & normalizes 12-digit Aadhaar.<br/>Blocks duplicate households.
    AS-->>W: Saved locally as "pending"
    W->>Q: 2. Enqueue CREATE / UPDATE job

    alt Device is Offline
        Note over Q: Persisted safely in local Sync Queue
    else Device is Online (or Reconnects)
        Net->>Q: 3. Trigger SyncService.executeSync()
        Q->>Cloud: 4. Upsert record to field_records
        Cloud-->>Q: 5. Acknowledged
        Q->>AS: 6. Mark queue item & record as "synced"
    end
```

#### Record Status Lifecycle

```mermaid
stateDiagram-v2
    [*] --> draft: Save Draft
    [*] --> pending: Submit Survey
    draft --> pending: Resume & Submit
    pending --> synced: SyncService uploads to Supabase
    synced --> approved: Supervisor approves
    synced --> rejected: Supervisor rejects (with reason)
```

---

### 2. Cloud Database & Authentication ([supabaseClient.ts](src/services/supabaseClient.ts), [authService.ts](src/services/authService.ts))

#### Supabase Schema

```mermaid
erDiagram
    app_users {
        string id PK
        string username
        string password
        string name
        string role "supervisor | field_worker"
        string email
        string created_at
    }

    field_records {
        string id PK
        string site_name
        float latitude
        float longitude
        string observation_type
        jsonb data "CensusData JSON"
        string photo_url
        string status "pending | synced | approved | rejected"
        int version
        jsonb vector_clock
        string submitted_by FK
        string submitted_by_name
        string reviewed_by
        string reviewed_by_name
        string reviewed_at
        string supervisor_notes
        string updated_at
    }

    app_users ||--o{ field_records : "submits / reviews"
```

#### Online-First Auth & Offline Credential Cache

- **First Sign-In Requires Internet:** `AuthService.login()` verifies credentials against Supabase `app_users` first (using an 8-second `AbortController` fetch timeout in `supabaseClient.ts` so stalled rural connections fall back quickly).
- **Salted Local Credential Cache:** Upon successful online authentication, a salted digest (`hashCredential` in [helpers.ts](src/utils/helpers.ts)) is stored in `@offdp_cached_credentials_v1`, allowing that user to sign in offline on the same device.
- **Cache Invalidation & Session Refresh:** Server-side credential rejections revoke stale local cached credentials, and `AuthService.refreshSessionUser()` re-validates auto-logged-in sessions when online so role updates or deleted accounts take effect immediately.
- **Role-Based Data Isolation:** When pulling from Supabase (`StorageService.getRecords`), Field Workers fetch only records where `submitted_by == user.id`, while Supervisors pull all master census records.
- **User Directory Governance:** Creating, editing, or deleting accounts in **User Management** requires an active internet connection so `app_users` remains the single source of truth. The primary default supervisor (`narayan`) and the active session account are protected from deletion.

```mermaid
flowchart TD
    Start["Enter Username & Password"] --> Supa["Attempt Supabase app_users Lookup<br/>(8s request timeout)"]
    Supa -->|"Server Authenticated"| Cache["Cache Salted Hash in AsyncStorage"]
    Cache --> Success["Login Success → Dashboard"]
    Supa -->|"Server Rejected"| Revoke["Invalidate Stale Local Cache"]
    Revoke --> Fail["Show Invalid Credentials"]

    Supa -->|"Network / Timeout Error"| HasCache{"Previously Signed In<br/>on This Device?"}
    HasCache -->|"Yes"| VerifyHash["Verify Against Local Password Hash"]
    VerifyHash -->|"Match"| Success
    VerifyHash -->|"Mismatch"| Fail
    HasCache -->|"No"| NeedNet["Require Internet for First Sign-In"]
```

---

### 3. Mobile UI & Navigation ([App.tsx](App.tsx), [src/screens/](src/screens), [src/components/](src/components))

```mermaid
flowchart TD
    Splash["1. Splash Screen<br/>(2.8s or tap)"] -->|"Remember Me = true"| Dash["3. Dashboard<br/>(Role-Aware + Live Network Badge)"]
    Splash -->|"Not signed in"| Login["2. Login Screen<br/>(Supervisor / Field Worker)"]
    Login --> Dash

    Dash -->|"Field Worker"| DC["4. Data Collection<br/>(Census Form + GPS + Photo)"]
    Dash -->|"Field Worker"| MR["5. My Field Records<br/>(All / Drafts / Pending / Synced)"]
    Dash -->|"Field Worker"| SQ["6. Synchronization & Queue<br/>(Manual Sync + Settings)"]

    Dash -->|"Supervisor"| SR["7. Supervisor Review<br/>(Approve / Reject / Inline Edit)"]
    Dash -->|"Supervisor"| AR["8. All Master Census Data<br/>(Search All Households)"]
    Dash -->|"Supervisor"| UM["9. User Management<br/>(Create / Edit / Delete Users)"]
```

| # | Screen | Role Access | Features |
|---|---|---|---|
| **1** | **Splash Screen** | All | Purple gradient (`#27124f` → `#542699`), OFFDP brand mark, *"Collect • Store Offline • Sync Later"*, auto-advances after 2.8s (or tap to continue). |
| **2** | **Login** | All | Role selector (*Supervisor* / *Field Worker*), password visibility toggle, *Remember me*, role-mismatch confirmation, and online/offline auth. |
| **3** | **Dashboard** | All (Role-Aware) | Pull-to-refresh, user/role summary, live *Online / Offline* badge, and role-specific quick actions & metrics. |
| **4** | **Data Collection** | Field Worker | GPS capture (`expo-location`), camera/gallery photo picker (`expo-image-picker`), Digital Census 2026 form (Head of Family, Aadhaar UID, Demographics, Housing, 8 Amenities, Occupation & Income), *Save Draft* & *Submit Survey*. |
| **5** | **My Field Records** | Field Worker | Filter tabs (*All*, *Drafts*, *Pending*, *Synced*), live search, pull-to-refresh, draft resume/delete, and detail inspection modal. |
| **6** | **Synchronization & Queue** | Field Worker | Persistent offline queue view, manual *Sync Now* with progress indicator, *Background Sync* & *Wi-Fi Only* toggles, and last sync timestamp. |
| **7** | **Supervisor Review** | Supervisor | *Pending*, *Approved*, and *Rejected* tabs; household detail modal; *Approve*, *Reject* (with required reason), and inline *Edit Record* with supervisor notes. |
| **8** | **All Master Census Data** | Supervisor | Master view across all statuses (*All*, *Approved*, *Synced*, *Pending*, *Draft*), multi-field search, pull-to-refresh, detail modal, and inline editing. |
| **9** | **User Management** | Supervisor | Create, edit, delete, and list Field Worker & Supervisor accounts synchronized with Supabase `app_users`. |

Navigation is handled via state in [App.tsx](App.tsx), paired with [HeaderBar.tsx](src/components/HeaderBar.tsx), the animated sliding [NavigationDrawer.tsx](src/components/NavigationDrawer.tsx), [StyledAlertModal.tsx](src/components/StyledAlertModal.tsx), and Android hardware `BackHandler` support.

---

## Project Structure

```text
OFFDP/
├── App.tsx                             # Root state container, NetInfo & 15s sync loop, screen router
├── app.json                            # Expo configuration & Android permissions
├── eas.json                            # EAS Build profiles (preview APK, production)
├── src/
│   ├── components/
│   │   ├── HeaderBar.tsx               # Top bar with back/menu controls & live Online/Offline badge
│   │   ├── NavigationDrawer.tsx        # Animated role-filtered sliding navigation menu
│   │   └── StyledAlertModal.tsx        # Custom alert/confirmation modal
│   ├── constants/
│   │   └── theme.ts                    # Color palette & elevation shadows
│   ├── screens/                        # 9 role-aware application screens
│   ├── services/
│   │   ├── supabaseClient.ts           # Supabase client, 8s timeout fetch, error classifier & health check
│   │   ├── authService.ts              # Online/offline auth, salted credential cache, user CRUD
│   │   ├── storageService.ts           # AsyncStorage persistence, Aadhaar de-dup, cloud pull/merge
│   │   └── syncService.ts              # Queue processor & Supabase upsert engine
│   ├── types/
│   │   └── index.ts                    # TypeScript interfaces (User, FieldRecord, CensusData, SyncQueueItem)
│   └── utils/
│       └── helpers.ts                  # Pure-JS UUID v4 generator & salted credential digest
```

---

## Role-Based Access & Default Credentials

- **Default Supervisor Account:**
  - **Username:** `narayan`
  - **Password:** `admin`
- **Field Worker Accounts:** Created and managed by a Supervisor in the **User Management** screen (stored in Supabase `app_users` and cached locally upon first online sign-in).

---

## Getting Started & Building

### 1. Install Dependencies
```bash
npm install
```

### 2. Development Server (Expo Go)
1. Install **Expo Go** on [Android](https://play.google.com/store/apps/details?id=host.exp.exponent) or [iOS](https://apps.apple.com/app/expo-go/id982107779).
2. Start the Metro bundler:
   ```bash
   npx expo start
   ```
   - Use `npx expo start --tunnel` if your phone and PC are on different networks.
   - Use `npx expo start --offline` for local-only Metro startup without Expo account login.

### 3. Build Standalone Android APK via EAS Cloud (Recommended)
[`eas.json`](eas.json) is configured with a `preview` profile that outputs a directly installable `.apk`:
```bash
npx eas-cli build -p android --profile preview
```

### 4. Local Android Build
With Android Studio / Android SDK configured locally:
```bash
npx expo run:android
```

### 5. Typecheck
```bash
npx tsc --noEmit
```
