import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import { isCurrentYoutubeConsent, YoutubeGrantRevoked } from '@gitroom/nestjs-libraries/integrations/youtube.erasure';

@Injectable()
export class RefreshIntegrationService {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}
  async refresh(integration: Integration, cause = ''): Promise<false | AuthTokenDetails> {
    if (integration.providerIdentifier === 'youtube') {
      const current = await this._integrationService.getIntegrationById(integration.organizationId, integration.id);
      if (!isCurrentYoutubeConsent(integration, current) || current?.token !== integration.token || current?.refreshToken !== integration.refreshToken) {
        return false;
      }
    }
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const refresh = await this.refreshProcess(integration, socialProvider, cause);

    if (!refresh) {
      return false as const;
    }

    if (integration.providerIdentifier === 'youtube') {
      const saved = await this._integrationService.saveYoutubeRefreshedGrant(
        integration, refresh.accessToken, refresh.refreshToken ?? integration.refreshToken ?? '', refresh.expiresIn ?? 0
      );
      return saved ? refresh : false;
    }

    // disconnect-purge-v1: never write fresh tokens into a channel that was
    // deleted while the refresh was running.
    const current = await this._integrationService.getIntegrationById(
      integration.organizationId,
      integration.id
    );
    if (!current || current.deletedAt) {
      return false as const;
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      !!socialProvider.oneTimeToken,
      integration.organizationId,
      integration.name,
      integration.picture!,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn
    );

    return refresh;
  }

  public async setBetweenSteps(integration: Integration, cause = '') {
    await this._integrationService.setBetweenRefreshSteps(integration.id);
    await this._integrationService.informAboutRefreshError(
      integration.organizationId,
      integration,
      cause
    );
  }

  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflow`, {
        workflowId: `refresh_${id}`,
        args: [{integrationId: id, organizationId: orgId}],
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
      });
  }

  private async refreshProcess(
    integration: Integration,
    socialProvider: SocialProvider,
    cause = ''
  ): Promise<AuthTokenDetails | false> {
    let refresh: false | AuthTokenDetails;
    try {
      refresh = await socialProvider.refreshToken(integration.refreshToken);
    } catch (error) {
      if (integration.providerIdentifier === 'youtube' && error instanceof YoutubeGrantRevoked) {
        await this._integrationService.eraseRevokedYoutubeGrant(integration);
        return false;
      }
      refresh = false;
    }

    if (!refresh || !refresh.accessToken) {
      await this._integrationService.refreshNeeded(
        integration.organizationId,
        integration.id
      );

      await this._integrationService.informAboutRefreshError(
        integration.organizationId,
        integration,
        cause
      );

      await this._integrationService.disconnectChannel(
        integration.organizationId,
        integration
      );

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return refresh;
    }

    const reConnect = await socialProvider.reConnect(
      integration.rootInternalId,
      integration.internalId,
      refresh.accessToken
    );

    return {
      ...refresh,
      ...reConnect,
    };
  }
}
