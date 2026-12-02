import AsyncStorage from '@react-native-async-storage/async-storage';
import { User, UserRole } from '../types';
import { supabase, isSupabaseConfigured, isSupabaseNetworkError } from './supabaseClient';
import { generateUUID, hashCredential } from '../utils/helpers';

const AUTH_STORAGE_KEY = '@offdp_authenticated_user_v2';
const USERS_STORAGE_KEY = '@offdp_registered_users_v3';
const CACHED_CREDENTIALS_KEY = '@offdp_cached_credentials_v1';
const REMEMBER_ME_KEY = '@offdp_remember_me_v2';

const USER_PUBLIC_COLUMNS = 'id, username, name, role, email, created_at';
const PROTECTED_ADMIN_USERNAME = 'narayan';

interface CachedCredential {
  user: User;
  passwordHash: string;
  cachedAt: string;
}

export class AuthService {
  private static refreshSessionPromise: Promise<User | null> | null = null;
  private static lastSessionRefreshAt: number = 0;

  private static normalizeUsername(raw: string): string {
    return raw.trim().toLowerCase();
  }

  private static mapCloudUser(
    row: any,
    cachedOffline: boolean,
    tokenSuffix?: string
  ): User {
    const suffix = tokenSuffix ? `_${tokenSuffix}` : '';
    return {
      id: row.id,
      username: row.username,
      name: row.name,
      role: row.role as UserRole,
      email: row.email,
      cachedOffline,
      token: `jwt_${row.username}${suffix}`,
      createdAt: row.created_at,
    };
  }

  private static async readLocalUsers(): Promise<User[]> {
    try {
      const data = await AsyncStorage.getItem(USERS_STORAGE_KEY);
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  private static async writeLocalUsers(users: User[]): Promise<void> {
    await AsyncStorage.setItem(USERS_STORAGE_KEY, JSON.stringify(users));
  }

  private static async getCachedCredentialsMap(): Promise<Record<string, CachedCredential>> {
    try {
      const raw = await AsyncStorage.getItem(CACHED_CREDENTIALS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  private static async saveCachedCredential(user: User, plainPassword: string): Promise<void> {
    const map = await this.getCachedCredentialsMap();
    const key = this.normalizeUsername(user.username);
    const safeUser: User = { ...user, password: '', cachedOffline: true };
    map[key] = {
      user: safeUser,
      passwordHash: hashCredential(plainPassword, user.id),
      cachedAt: new Date().toISOString(),
    };
    await AsyncStorage.setItem(CACHED_CREDENTIALS_KEY, JSON.stringify(map));
  }

  /**
   * Syncs non-password profile fields (name, role, email) into the local
   * offline credential cache if this user has previously signed in on device.
   */
  private static async updateCachedUserMetadata(user: User): Promise<void> {
    const map = await this.getCachedCredentialsMap();
    const key = this.normalizeUsername(user.username);
    if (map[key]) {
      map[key] = {
        ...map[key],
        user: { ...user, password: '', cachedOffline: true },
      };
      await AsyncStorage.setItem(CACHED_CREDENTIALS_KEY, JSON.stringify(map));
    }
  }

  private static async removeCachedCredential(username: string): Promise<void> {
    const map = await this.getCachedCredentialsMap();
    const key = this.normalizeUsername(username);
    if (map[key]) {
      delete map[key];
      await AsyncStorage.setItem(CACHED_CREDENTIALS_KEY, JSON.stringify(map));
    }
  }

  private static async persistSession(user: User, rememberMe: boolean): Promise<void> {
    const safeUser: User = { ...user, password: '' };
    await AsyncStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(safeUser));
    await AsyncStorage.setItem(REMEMBER_ME_KEY, rememberMe ? 'true' : 'false');
  }

  /**
   * Fetches the user directory from Supabase (without selecting password hashes/values)
   * and caches it locally for offline viewing.
   */
  static async getUsers(isOnline: boolean = true, forceCloud: boolean = false): Promise<User[]> {
    const localUsers = await this.readLocalUsers();

    if ((isOnline || forceCloud) && isSupabaseConfigured()) {
      try {
        const { data: cloudUsers, error } = await supabase
          .from('app_users')
          .select(USER_PUBLIC_COLUMNS)
          .order('created_at', { ascending: true });

        if (!error && cloudUsers) {
          const cachedMap = await this.getCachedCredentialsMap();
          const mappedUsers: User[] = cloudUsers.map((cu: any) => {
            const key = this.normalizeUsername(cu.username || '');
            return this.mapCloudUser(cu, Boolean(cachedMap[key]));
          });

          await this.writeLocalUsers(mappedUsers);
          return mappedUsers;
        }
      } catch (err) {
        console.warn('Cloud user fetch fallback to local cache:', err);
      }
    }

    return localUsers;
  }

  /**
   * Creates a new user in Supabase `app_users`.
   * Intentionally requires internet so usernames remain globally unique.
   */
  static async createUser(
    userData: {
      username: string;
      password: string;
      name: string;
      role: UserRole;
      email?: string;
    },
    isOnline: boolean
  ): Promise<{ success: boolean; user?: User; error?: string; offlineBlocked?: boolean }> {
    if (!isOnline) {
      return {
        success: false,
        offlineBlocked: true,
        error: 'Internet connection is required to create a new user account.',
      };
    }

    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Cloud backend is not configured.' };
    }

    const cleanName = userData.name.trim();
    const cleanUsername = this.normalizeUsername(userData.username);
    const cleanPassword = userData.password.trim();

    if (!cleanName) {
      return { success: false, error: 'Full name is required.' };
    }
    if (!cleanUsername) {
      return { success: false, error: 'Username is required.' };
    }
    if (/\s/.test(cleanUsername)) {
      return { success: false, error: 'Username cannot contain spaces.' };
    }
    if (!cleanPassword) {
      return { success: false, error: 'Password is required.' };
    }
    if (userData.role !== 'field_worker' && userData.role !== 'supervisor') {
      return { success: false, error: 'Invalid user role.' };
    }

    try {
      const { data: existing, error: checkError } = await supabase
        .from('app_users')
        .select('id')
        .ilike('username', cleanUsername)
        .limit(1);

      if (checkError) {
        return { success: false, error: checkError.message };
      }

      if (existing && existing.length > 0) {
        return { success: false, error: 'Username already exists.' };
      }

      const newUser: User = {
        id: `user-${generateUUID()}`,
        username: cleanUsername,
        name: cleanName,
        role: userData.role,
        email: userData.email?.trim() || `${cleanUsername}@field.offdp.org`,
        cachedOffline: false,
        token: `jwt_${cleanUsername}_${Date.now()}`,
        createdAt: new Date().toISOString(),
      };

      const { error } = await supabase.from('app_users').insert({
        id: newUser.id,
        username: newUser.username,
        password: cleanPassword,
        name: newUser.name,
        role: newUser.role,
        email: newUser.email,
        created_at: newUser.createdAt,
      });

      if (error) {
        return { success: false, error: error.message };
      }

      await this.getUsers(true, true);
      return { success: true, user: newUser };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error while creating user. Please try again when online.',
      };
    }
  }

  /**
   * Updates an existing user in Supabase and keeps both the active session
   * and offline credential cache synchronized with any role/name/password changes.
   */
  static async updateUser(
    id: string,
    updates: { name?: string; password?: string; role?: UserRole; email?: string },
    isOnline: boolean
  ): Promise<{ success: boolean; user?: User; error?: string; offlineBlocked?: boolean }> {
    if (!isOnline) {
      return {
        success: false,
        offlineBlocked: true,
        error: 'Internet connection is required to update user accounts.',
      };
    }

    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Cloud backend is not configured.' };
    }

    const payload: Record<string, any> = {};
    if (updates.name !== undefined) {
      const trimmedName = updates.name.trim();
      if (!trimmedName) {
        return { success: false, error: 'Full name cannot be empty.' };
      }
      payload.name = trimmedName;
    }
    if (updates.password !== undefined && updates.password.trim()) {
      payload.password = updates.password.trim();
    }
    if (updates.role !== undefined) {
      payload.role = updates.role;
    }
    if (updates.email !== undefined) {
      payload.email = updates.email.trim();
    }

    if (Object.keys(payload).length === 0) {
      return { success: false, error: 'No changes provided to update.' };
    }

    try {
      const { data, error } = await supabase
        .from('app_users')
        .update(payload)
        .eq('id', id)
        .select(USER_PUBLIC_COLUMNS)
        .limit(1);

      if (error || !data || data.length === 0) {
        return { success: false, error: error?.message || 'User not found.' };
      }

      const row = data[0];
      const creds = await this.getCachedCredentialsMap();
      const key = this.normalizeUsername(row.username || '');
      const hasCachedCred = Boolean(creds[key]);
      const updatedUser = this.mapCloudUser(row, hasCachedCred);

      if (payload.password) {
        if (hasCachedCred) {
          await this.saveCachedCredential(updatedUser, payload.password);
        }
      } else if (hasCachedCred) {
        await this.updateCachedUserMetadata(updatedUser);
      }

      const currentSession = await this.getCurrentUser();
      if (currentSession && currentSession.id === id) {
        await AsyncStorage.setItem(
          AUTH_STORAGE_KEY,
          JSON.stringify({ ...updatedUser, cachedOffline: currentSession.cachedOffline })
        );
      }

      await this.getUsers(true, true);
      return { success: true, user: updatedUser };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to update user.' };
    }
  }

  /**
   * Deletes a user from Supabase and purges local directory/credential caches.
   */
  static async deleteUser(
    id: string,
    isOnline: boolean
  ): Promise<{ success: boolean; error?: string; offlineBlocked?: boolean }> {
    if (!isOnline) {
      return {
        success: false,
        offlineBlocked: true,
        error: 'Internet connection is required to delete user accounts.',
      };
    }

    if (!isSupabaseConfigured()) {
      return { success: false, error: 'Cloud backend is not configured.' };
    }

    const currentSession = await this.getCurrentUser();
    if (currentSession && currentSession.id === id) {
      return { success: false, error: 'You cannot delete your own active account.' };
    }

    try {
      const { data: rows, error: lookupError } = await supabase
        .from('app_users')
        .select('id, username')
        .eq('id', id)
        .limit(1);

      if (lookupError) {
        return { success: false, error: lookupError.message };
      }
      if (!rows || rows.length === 0) {
        return { success: false, error: 'User not found.' };
      }

      const target = rows[0];
      if (this.normalizeUsername(target.username || '') === PROTECTED_ADMIN_USERNAME) {
        return {
          success: false,
          error: 'The primary default supervisor "narayan" cannot be deleted.',
        };
      }

      const { error } = await supabase.from('app_users').delete().eq('id', id);
      if (error) {
        return { success: false, error: error.message };
      }

      await this.removeCachedCredential(target.username);

      const localUsers = await this.readLocalUsers();
      await this.writeLocalUsers(localUsers.filter((u) => u.id !== id));

      await this.getUsers(true, true);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to delete user.' };
    }
  }

  /**
   * Login flow:
   * - Attempts Supabase verification first when configured (handling flaky NetInfo states).
   * - Invalidates stale offline credentials if the server authoritatively rejects them.
   * - Falls back to salted local credential hashes only on network/timeout failure
   *   and only if the user has previously authenticated online on this device.
   */
  static async login(
    usernameInput: string,
    passwordInput: string,
    rememberMe: boolean = true,
    isOnline: boolean = true
  ): Promise<{ success: boolean; user?: User; error?: string; requiresInternet?: boolean }> {
    const uClean = this.normalizeUsername(usernameInput);
    const pClean = passwordInput.trim();

    if (!uClean || !pClean) {
      return { success: false, error: 'Username and password are required.' };
    }

    const cachedMap = await this.getCachedCredentialsMap();
    const cachedEntry = cachedMap[uClean];

    // 1. Try Supabase first when configured; fall back to offline cache only on network errors
    if (isSupabaseConfigured()) {
      try {
        const { data: rows, error } = await supabase
          .from('app_users')
          .select('*')
          .ilike('username', uClean)
          .limit(1);

        if (error) {
          if (!isSupabaseNetworkError(error)) {
            return { success: false, error: `Server error: ${error.message}` };
          }
          // Network/timeout failure -> fall through to offline cache check
        } else {
          if (!rows || rows.length === 0) {
            await this.removeCachedCredential(uClean);
            return { success: false, error: 'Invalid username or password.' };
          }

          const cloudUser = rows[0];
          if ((cloudUser.password ?? '').trim() !== pClean) {
            await this.removeCachedCredential(uClean);
            return { success: false, error: 'Invalid username or password.' };
          }

          const authenticatedUser = this.mapCloudUser(
            cloudUser,
            true,
            Date.now().toString()
          );

          await this.saveCachedCredential(authenticatedUser, pClean);
          await this.persistSession(authenticatedUser, rememberMe);
          return { success: true, user: authenticatedUser };
        }
      } catch (err) {
        if (!isSupabaseNetworkError(err)) {
          console.warn('Unexpected auth error, checking offline cache:', err);
        }
      }
    }

    // 2. Offline fallback: only permit users previously verified online on this device
    if (!cachedEntry) {
      return {
        success: false,
        requiresInternet: true,
        error: isOnline
          ? 'Unable to reach the authentication server. Please check your internet connection and try again.'
          : 'Internet connection is required for your first sign-in on this device. Connect to Wi-Fi or mobile data and sign in once to enable offline access.',
      };
    }

    const inputHash = hashCredential(pClean, cachedEntry.user.id);
    if (inputHash !== cachedEntry.passwordHash) {
      return { success: false, error: 'Invalid username or password.' };
    }

    const offlineUser: User = {
      ...cachedEntry.user,
      cachedOffline: true,
    };

    await this.persistSession(offlineUser, rememberMe);
    return { success: true, user: offlineUser };
  }

  /**
   * Re-validates an auto-logged-in session against Supabase when online so
   * role updates or account deletions take effect immediately, while safely
   * preserving offline sessions when disconnected.
   * Deduplicates concurrent or back-to-back startup calls.
   */
  static async refreshSessionUser(isOnline: boolean = true): Promise<User | null> {
    if (this.refreshSessionPromise) {
      return this.refreshSessionPromise;
    }

    const now = Date.now();
    if (now - this.lastSessionRefreshAt < 5000) {
      return this.getCurrentUser();
    }

    this.refreshSessionPromise = (async () => {
      const current = await this.getCurrentUser();
      if (!current) return null;

      if (!isOnline || !isSupabaseConfigured()) {
        return current;
      }

      try {
        const { data: rows, error } = await supabase
          .from('app_users')
          .select(USER_PUBLIC_COLUMNS)
          .eq('id', current.id)
          .limit(1);

        this.lastSessionRefreshAt = Date.now();

        if (error) {
          return current;
        }

        if (!rows || rows.length === 0) {
          await this.removeCachedCredential(current.username);
          await this.logout();
          return null;
        }

        const freshUser = this.mapCloudUser(rows[0], true);
        await AsyncStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(freshUser));
        await this.updateCachedUserMetadata(freshUser);
        return freshUser;
      } catch {
        this.lastSessionRefreshAt = Date.now();
        return current;
      }
    })();

    try {
      return await this.refreshSessionPromise;
    } finally {
      this.refreshSessionPromise = null;
    }
  }

  static async getCurrentUser(): Promise<User | null> {
    try {
      const data = await AsyncStorage.getItem(AUTH_STORAGE_KEY);
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  }

  static async shouldAutoLogin(): Promise<boolean> {
    try {
      const remember = await AsyncStorage.getItem(REMEMBER_ME_KEY);
      if (remember !== 'true') return false;
      const user = await this.getCurrentUser();
      return Boolean(user);
    } catch {
      return false;
    }
  }

  static async logout(): Promise<void> {
    this.lastSessionRefreshAt = 0;
    await AsyncStorage.removeItem(AUTH_STORAGE_KEY);
    await AsyncStorage.setItem(REMEMBER_ME_KEY, 'false');
  }
}
