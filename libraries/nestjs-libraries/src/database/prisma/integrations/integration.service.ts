import {
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  AnalyticsData,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { Integration, Organization } from '@prisma/client';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import dayjs from 'dayjs';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  NotEnoughScopes,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { difference, uniq } from 'lodash';
import utc from 'dayjs/plugin/utc';
import { AutopostRepository } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { TemporalService } from 'nestjs-temporal-core';
import { Connection } from '@temporalio/client';
import { isOwnedYoutubePicture, isYoutubeErasurePending, YOUTUBE_ERASURE_DONE } from '@gitroom/nestjs-libraries/integrations/youtube.erasure';
import { purgedIntegrationData } from '@gitroom/nestjs-libraries/integrations/disconnect.purge';
import {
  connectMultiplePages,
  multiPageSelections,
} from '@gitroom/nestjs-libraries/integrations/meta.multi.page';

dayjs.extend(utc);

@Injectable()
export class IntegrationService {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integrationRepository: IntegrationRepository,
    private _autopostsRepository: AutopostRepository,
    private _integrationManager: IntegrationManager,
    private _notificationService: NotificationService,
    @Inject(forwardRef(() => RefreshIntegrationService))
    private _refreshIntegrationService: RefreshIntegrationService,
    private _temporalService: TemporalService
  ) {}

  async changeActiveCron(orgId: string) {
    const data = await this._autopostsRepository.getAutoposts(orgId);

    for (const item of data.filter((f) => f.active)) {
      try {
        await this._temporalService.terminateWorkflow(`autopost-${item.id}`);
      } catch (err) {}
    }

    return true;
  }

  getMentions(platform: string, q: string) {
    return this._integrationRepository.getMentions(platform, q);
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    return this._integrationRepository.insertMentions(platform, mentions);
  }

  async setTimes(
    orgId: string,
    integrationId: string,
    times: IntegrationTimeDto
  ) {
    return this._integrationRepository.setTimes(orgId, integrationId, times);
  }

  updateProviderSettings(org: string, id: string, additionalSettings: string) {
    return this._integrationRepository.updateProviderSettings(
      org,
      id,
      additionalSettings
    );
  }

  checkPreviousConnections(org: string, id: string) {
    return this._integrationRepository.checkPreviousConnections(org, id);
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn?: number,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string
  ) {
    const uploadedPicture = picture
      ? picture?.indexOf('imagedelivery.net') > -1
        ? picture
        : await this.storage.uploadSimple(picture).catch((err) => {
            console.log('Failed to upload profile picture:', picture, err);
            return undefined;
          })
      : undefined;

    return this._integrationRepository.createOrUpdateIntegration(
      additionalSettings,
      oneTimeToken,
      org,
      name,
      uploadedPicture,
      type,
      internalId,
      provider,
      token,
      refreshToken,
      expiresIn,
      username,
      isBetweenSteps,
      refresh,
      timezone,
      customInstanceDetails
    );
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integrationRepository.updateIntegrationGroup(org, id, group);
  }

  updateOnCustomerName(org: string, id: string, name: string) {
    return this._integrationRepository.updateOnCustomerName(org, id, name);
  }

  getIntegrationsList(org: string) {
    return this._integrationRepository.getIntegrationsList(org);
  }

  getChannelHealth(org: string, includeDeleted = false) {
    return this._integrationRepository.getChannelHealth(org, includeDeleted);
  }

  getIntegrationForOrder(id: string, order: string, user: string, org: string) {
    return this._integrationRepository.getIntegrationForOrder(
      id,
      order,
      user,
      org
    );
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integrationRepository.updateNameAndUrl(id, name, url);
  }

  async getIntegrationById(org: string, id: string) {
    const integration = await this._integrationRepository.getIntegrationById(org, id);
    if (integration?.providerIdentifier === 'youtube' && integration.deletedAt) return null;
    return integration;
  }

  async getYoutubeErasureStatus(org: string, id: string): Promise<'ACTIVE' | 'PENDING' | 'ERASED' | 'ERASED_REVOCATION_UNCONFIRMED' | 'LEGACY' | null> {
    const row = await this._integrationRepository.getIntegrationById(org, id);
    if (row?.providerIdentifier !== 'youtube') return null;
    if (!row.deletedAt) return 'ACTIVE';
    if (isYoutubeErasurePending(row)) return 'PENDING';
    if (row.internalId === YOUTUBE_ERASURE_DONE + row.id && !row.token && !row.refreshToken && !row.youtubeErasureChannelId) return row.youtubeErasureRevocationUnconfirmed ? 'ERASED_REVOCATION_UNCONFIRMED' : 'ERASED';
    return 'LEGACY';
  }

  saveYoutubeRefreshedGrant(integration: Integration, accessToken: string, refreshToken: string, expiresIn: number) {
    return this._integrationRepository.saveYoutubeRefreshedGrant(integration, accessToken, refreshToken, expiresIn);
  }

  async refreshToken(provider: SocialProvider, refresh: string) {
    try {
      const { refreshToken, accessToken, expiresIn } =
        await provider.refreshToken(refresh);

      if (!refreshToken || !accessToken || !expiresIn) {
        return false;
      }

      return { refreshToken, accessToken, expiresIn };
    } catch (e) {
      return false;
    }
  }

  async disconnectChannel(orgId: string, integration: Integration, err = '') {
    await this._integrationRepository.disconnectChannel(orgId, integration.id);
    await this.informAboutRefreshError(orgId, integration, err);
  }

  // A reconnect that came back from a different provider (MIGRATE_PROVIDERS):
  // match the disconnected channel by profile and move it to the new provider
  // in place, so scheduled posts, settings and customers survive. Throws the
  // same error as a mismatched reconnect when the migration is not configured
  // or the user connected a different account.
  async migrateIntegration(
    org: string,
    oldInternalId: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const existing = await this._integrationRepository.getIntegrationByInternalId(
      org,
      oldInternalId
    );

    if (
      !existing ||
      this._integrationManager.getMigrationTarget(
        existing.providerIdentifier
      ) !== newProvider
    ) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    const oldProvider = this._integrationManager.getSocialIntegration(
      existing.providerIdentifier
    );

    if (!oldProvider.migrationMatch(auth, existing)) {
      throw new NotEnoughScopes(
        `Please connect the same account (@${existing.profile}) that needs to be refreshed`
      );
    }

    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      throw new NotEnoughScopes(
        'This account is already connected as another channel, please delete one of them first'
      );
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  // A fresh connect of a migration target (MIGRATE_PROVIDERS) for an account
  // the org already has on the source provider: adopt that channel instead of
  // creating a confusing duplicate - the channel is migrated in place exactly
  // like a reconnect, and the follow-up upsert stores the fresh tokens. A no-op
  // when nothing matches, so a genuinely new account still creates a channel.
  async migrateIntegrationOnConnect(
    org: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const sources = this._integrationManager.getMigrationSources(newProvider);
    if (
      !sources.length ||
      this._integrationManager.getSocialIntegration(newProvider).isBetweenSteps
    ) {
      return;
    }

    // the account already exists on the new provider: the normal upsert
    // updates it, nothing to adopt
    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      return;
    }

    const existing = (
      await this._integrationRepository.getIntegrationsList(org)
    ).find(
      (p) =>
        sources.includes(p.providerIdentifier) &&
        this._integrationManager
          .getSocialIntegration(p.providerIdentifier)
          .migrationMatch(auth, p)
    );

    if (!existing) {
      return;
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  async informAboutRefreshError(
    orgId: string,
    integration: Integration,
    err = ''
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      `Could not refresh your ${integration.providerIdentifier} channel ${err}`,
      `Could not refresh your ${integration.providerIdentifier} channel ${err}. Please go back to the system and connect it again ${process.env.FRONTEND_URL}/launches`,
      true,
      false,
      'info'
    );
  }

  async refreshNeeded(org: string, id: string) {
    return this._integrationRepository.refreshNeeded(org, id);
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integrationRepository.setBetweenRefreshSteps(id);
  }

  async refreshTokens() {
    const integrations = await this._integrationRepository.needsToBeRefreshed();
    for (const integration of integrations) {
      if (integration.providerIdentifier === 'youtube') {
        await this._refreshIntegrationService.refresh(integration);
        continue;
      }
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      );

      const data = await this.refreshToken(provider, integration.refreshToken!);

      if (!data) {
        await this.informAboutRefreshError(
          integration.organizationId,
          integration
        );
        await this._integrationRepository.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        return;
      }

      const { refreshToken, accessToken, expiresIn } = data;

      await this.createOrUpdateIntegration(
        undefined,
        !!provider.oneTimeToken,
        integration.organizationId,
        integration.name,
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        accessToken,
        refreshToken,
        expiresIn
      );
    }
  }

  async disableChannel(org: string, id: string) {
    return this._integrationRepository.disableChannel(org, id);
  }

  async enableChannel(org: string, totalChannels: number, id: string) {
    const integrations = (
      await this._integrationRepository.getIntegrationsList(org)
    ).filter((f) => !f.disabled);
    if (
      !!process.env.STRIPE_PUBLISHABLE_KEY &&
      integrations.length >= totalChannels
    ) {
      throw new Error('You have reached the maximum number of channels');
    }

    return this._integrationRepository.enableChannel(org, id);
  }

  async getPostsForChannel(org: string, id: string) {
    return this._integrationRepository.getPostsForChannel(org, id);
  }

  // disconnect-purge-v1: purge first, then revoke at the provider with the
  // tokens read before the purge. Revocation never blocks the deletion.
  async deleteChannel(org: string, id: string) {
    const integration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (integration?.providerIdentifier === 'youtube') {
      const retired = await this._integrationRepository.beginYoutubeErasure(org, id);
      if (!retired) return retired;
      if (isYoutubeErasurePending(retired)) await this.reconcileYoutubeErasure(retired).catch(() => false);
      // Pending erasure material is never returned to the caller.
      return { ...retired, ...purgedIntegrationData(), rootInternalId: null, youtubeErasureChannelId: null };
    }
    const deleted = await this._integrationRepository.deleteChannel(org, id);
    if (integration && !integration.deletedAt) {
      await this.revokeDeletedChannelToken(integration);
    }
    return deleted;
  }

  async reconcilePendingYoutubeErasures() {
    const due = await this._integrationRepository.youtubeGrantsDueForCheck();
    for (const integration of due) {
      // Explicit invalid_grant from a refresh starts erasure through the same
      // path. A transient error must never be treated as revoked consent.
      await this._refreshIntegrationService.refresh(integration).catch(() => false);
    }
    const pending = await this._integrationRepository.pendingYoutubeErasures();
    let incomplete = 0;
    for (const integration of pending) {
      if (!(await this.reconcileYoutubeErasure(integration).catch(() => false))) incomplete++;
    }
    if (incomplete) console.warn(JSON.stringify({ event: 'youtube_erasure_pending', count: incomplete }));
  }

  async eraseRevokedYoutubeGrant(integration: Integration) {
    const row = await this._integrationRepository.beginYoutubeErasure(integration.organizationId, integration.id, {
      token: integration.token,
      refreshToken: integration.refreshToken,
    });
    if (!row || !isYoutubeErasurePending(row) || row.token !== integration.token || row.refreshToken !== integration.refreshToken) return;
    // An explicit invalid_grant is confirmation of this particular revoked
    // credential pair. No second provider revocation request is needed.
    if (await this._integrationRepository.clearPendingYoutubeCredentials(row)) {
      await this.reconcileYoutubeErasure({ ...row, token: '', refreshToken: null }).catch(() => false);
    }
  }

  private async reconcileYoutubeErasure(row: Integration) {
    if (!isYoutubeErasurePending(row)) return false;

    if (row.token || row.refreshToken) {
      const shared = await this._integrationRepository.isTokenShared(row.id, row.token, row.refreshToken);
      const revoked = shared || await this.revokeDeletedChannelToken(row);
      // A provider outage must not retain the user's credentials indefinitely.
      // The unresolved provider revocation stays visible to the privacy owner.
      if (!revoked && Date.now() - row.deletedAt!.getTime() < 86400_000) return false;
      if (!(await this._integrationRepository.clearPendingYoutubeCredentials(row, revoked))) return false;
      if (!revoked) console.warn(JSON.stringify({ event: 'youtube_revocation_unconfirmed_local_credentials_erased' }));
    }

    const client = this._temporalService.client.getRawClient();
    const connection = client.connection as Connection;
    const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
    const posts = await this._integrationRepository.youtubeErasurePostIds(row.organizationId, row.id);
    const ids = [row.id, ...posts.map(({ id }) => id)];
    if (ids.some((id) => !/^[A-Za-z0-9_-]+$/.test(id))) return false;
    const queries = [
      `WorkflowId = "refresh_${row.id}"`,
      ...posts.flatMap(({ id }) => [`postId = "${id}"`, `WorkflowId = "post_${id}"`]),
    ];
    const seen = new Set<string>();
    let terminated = false;
    for (const query of queries) {
      for await (const execution of client.workflow.list({ query })) {
        const key = execution.workflowId + ':' + execution.runId;
        if (seen.has(key)) continue;
        seen.add(key);
        const handle = client.workflow.getHandle(execution.workflowId, execution.runId);
        if ((await handle.describe()).status.name.toUpperCase() === 'RUNNING') {
          await handle.terminate('YouTube consent disconnected');
          terminated = true;
          continue;
        }
        await connection.workflowService.deleteWorkflowExecution({ namespace, workflowExecution: { workflowId: execution.workflowId, runId: execution.runId } });
      }
    }
    // A separate reconciliation pass verifies that terminated histories have
    // closed; completion cannot race an in-flight provider activity.
    if (terminated) return false;

    if (row.picture && isOwnedYoutubePicture(row.picture, process.env.FRONTEND_URL, process.env.CLOUDFLARE_BUCKET_URL) &&
      !(await this._integrationRepository.youtubePictureIsShared(row.id, row.picture))) {
      try {
        await this.storage.removeFile(row.picture);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
    }
    return this._integrationRepository.completeYoutubeErasure(row);
  }

  async revokeDeletedChannelToken(integration: Integration) {
    try {
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      );
      if (
        !provider?.revokeToken ||
        (!integration.token && !integration.refreshToken) ||
        (await this._integrationRepository.isTokenShared(
          integration.id,
          integration.token,
          integration.refreshToken
        ))
      ) {
        return false;
      }
      return await provider.revokeToken(
        integration.token,
        integration.refreshToken
      );
    } catch {
      return false;
    }
  }

  async disableIntegrations(org: string, totalChannels: number) {
    return this._integrationRepository.disableIntegrations(org, totalChannels);
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integrationRepository.checkForDeletedOnceAndUpdate(org, page);
  }

  async saveProviderPage(org: string, id: string, data: any) {
    const getIntegration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (!getIntegration || getIntegration.deletedAt) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    if (!getIntegration.inBetweenSteps) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    const provider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (!provider.fetchPageInformation) {
      throw new HttpException(
        'Provider does not support page selection',
        HttpStatus.BAD_REQUEST
      );
    }

    // meta-multi-page-v1: several ticked Pages become several channels.
    const selections = multiPageSelections(
      getIntegration.providerIdentifier,
      data
    );
    if (selections) {
      if (getIntegration.deletedAt) {
        throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
      }
      const expiresIn = getIntegration.tokenExpiration
        ? Math.max(
            60,
            Math.floor(
              (new Date(getIntegration.tokenExpiration).getTime() - Date.now()) /
                1000
            )
          )
        : undefined;
      return connectMultiplePages({
        token: getIntegration.token,
        data,
        selections,
        fetchPageInformation: (token, page) =>
          provider.fetchPageInformation!(token, page),
        save: (page) =>
          this.createOrUpdateIntegration(
            undefined,
            false,
            org,
            page.name,
            page.picture || undefined,
            'social',
            String(page.id),
            getIntegration.providerIdentifier,
            page.access_token,
            getIntegration.refreshToken || '',
            expiresIn,
            page.username,
            false
          ),
        retire: () =>
          this._integrationRepository.deleteChannel(org, getIntegration.id),
      });
    }

    const getIntegrationInformation = await provider.fetchPageInformation(
      getIntegration.token,
      data
    );

    await this.checkForDeletedOnceAndUpdate(
      org,
      String(getIntegrationInformation.id)
    );
    await this._integrationRepository.updateIntegration(id, {
      picture: getIntegrationInformation.picture,
      internalId: String(getIntegrationInformation.id),
      organizationId: org,
      name: getIntegrationInformation.name,
      inBetweenSteps: false,
      token: getIntegrationInformation.access_token,
      profile: getIntegrationInformation.username,
    });

    return { success: true };
  }

  async checkAnalytics(
    org: Organization,
    integration: string,
    date: string,
    forceRefresh = false
  ): Promise<AnalyticsData[]> {
    const getIntegration = await this.getIntegrationById(org.id, integration);

    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    if (getIntegration.type !== 'social') {
      return [];
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (
      dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) ||
      forceRefresh
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this.disconnectChannel(org.id, getIntegration);
        return [];
      }
    }

    const getIntegrationData = await ioRedis.get(
      `integration:${org.id}:${integration}:${date}`
    );
    if (getIntegrationData) {
      return JSON.parse(getIntegrationData);
    }

    if (integrationProvider.analytics) {
      try {
        const loadAnalytics = await integrationProvider.analytics(
          getIntegration.internalId,
          getIntegration.token,
          +date
        );
        await ioRedis.set(
          `integration:${org.id}:${integration}:${date}`,
          JSON.stringify(loadAnalytics),
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : 3600
        );
        return loadAnalytics;
      } catch (e) {
        if (e instanceof RefreshToken) {
          return this.checkAnalytics(org, integration, date, true);
        }
      }
    }

    return [];
  }

  customers(orgId: string) {
    return this._integrationRepository.customers(orgId);
  }

  getPlugsByIntegrationId(org: string, integrationId: string) {
    return this._integrationRepository.getPlugsByIntegrationId(
      org,
      integrationId
    );
  }

  async processInternalPlug(
    data: {
      post: string;
      originalIntegration: string;
      integration: string;
      plugName: string;
      orgId: string;
      delay: number;
      information: any;
    },
    forceRefresh = false
  ): Promise<any> {
    const originalIntegration =
      await this._integrationRepository.getIntegrationById(
        data.orgId,
        data.originalIntegration
      );

    const getIntegration = await this._integrationRepository.getIntegrationById(
      data.orgId,
      data.integration
    );

    if (!getIntegration || !originalIntegration) {
      return;
    }

    const getAllInternalPlugs = this._integrationManager
      .getInternalPlugs(getIntegration.providerIdentifier)
      .internalPlugs.find((p: any) => p.identifier === data.plugName);

    if (!getAllInternalPlugs) {
      return;
    }

    const getSocialIntegration = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // @ts-ignore
    await getSocialIntegration?.[getAllInternalPlugs.methodName]?.(
      getIntegration,
      originalIntegration,
      data.post,
      data.information
    );

    return;
  }

  async processPlugs(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    const getPlugById = await this._integrationRepository.getPlug(data.plugId);
    if (!getPlugById) {
      return true;
    }

    const integration = this._integrationManager.getSocialIntegration(
      getPlugById.integration.providerIdentifier
    );

    // @ts-ignore
    const process = await integration[getPlugById.plugFunction](
      getPlugById.integration,
      data.postId,
      JSON.parse(getPlugById.data).reduce((all: any, current: any) => {
        all[current.name] = current.value;
        return all;
      }, {})
    );

    if (process) {
      return true;
    }

    if (data.totalRuns === data.currentRun) {
      return true;
    }

    return false;
  }

  async createOrUpdatePlug(
    orgId: string,
    integrationId: string,
    body: PlugDto
  ) {
    const { activated } = await this._integrationRepository.createOrUpdatePlug(
      orgId,
      integrationId,
      body
    );

    return {
      activated,
    };
  }

  async changePlugActivation(orgId: string, plugId: string, status: boolean) {
    const { id, integrationId, plugFunction } =
      await this._integrationRepository.changePlugActivation(
        orgId,
        plugId,
        status
      );

    return { id };
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._integrationRepository.getPlugs(orgId, integrationId);
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    const exisingData = await this._integrationRepository.loadExisingData(
      methodName,
      integrationId,
      id
    );
    const loadOnlyIds = exisingData.map((p) => p.value);
    return difference(id, loadOnlyIds);
  }

  async findFreeDateTime(
    orgId: string,
    integrationsId?: string
  ): Promise<number[]> {
    const findTimes = await this._integrationRepository.getPostingTimes(
      orgId,
      integrationsId
    );
    return uniq(
      findTimes.reduce((all: any, current: any) => {
        return [
          ...all,
          ...JSON.parse(current.postingTimes).map(
            (p: { time: number }) => p.time
          ),
        ];
      }, [] as number[])
    );
  }
}
