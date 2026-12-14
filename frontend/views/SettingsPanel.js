var
  kind = require('enyo/kind'),
  Spinner = require('moonstone/Spinner'),
  DataRepeater = require('enyo/DataRepeater'),
  Collection = require('enyo/Collection'),
  Model = require('enyo/Model'),
  AjaxSource = require('enyo/AjaxSource'),
  Dialog = require('moonstone/Dialog'),
  Panel = require('moonstone/Panel'),
  Scroller = require('moonstone/Scroller'),
  Divider = require('moonstone/Divider'),
  ToggleItem = require('moonstone/ToggleItem'),
  Tooltip = require('moonstone/Tooltip'),
  Icon = require('moonstone/Icon'),
  IconButton = require('moonstone/IconButton'),
  Button = require('moonstone/Button'),
  Input = require('moonstone/Input'),
  InputDecorator = require('moonstone/InputDecorator'),
  ObjectActionDecorator = require('moonstone/ObjectActionDecorator'),
  ItemOverlay = require('moonstone/ItemOverlay'),
  ItemOverlaySupport = ItemOverlay.ItemOverlaySupport,
  Marquee = require('moonstone/Marquee'),
  MarqueeText = Marquee.Text,
  Item = require('moonstone/Item'),
  Popup = require('moonstone/Popup'),
  TooltipDecorator = require('moonstone/TooltipDecorator'),
  LabeledTextItem = require('moonstone/LabeledTextItem'),
  LunaService = require('enyo-webos/LunaService'),
  ConfigUtils = require('../configutils.js');

var not = function (x) { return !x };

var magic = {t: 0, n: 0};

module.exports = kind({
  name: 'SettingsPanel',
  kind: Panel,
  title: 'Settings',
  headerType: 'medium',
  components: [
    {
      kind: Scroller, fit: true, components: [
        {
          classes: 'moon-hspacing top', components: [
            {
              components: [
                {kind: Divider, content: 'Root configuration'},
                {kind: ToggleItem, name: 'telnet', disabled: true, content: 'Telnet', onchange: 'updateConfiguration'},
                {kind: ToggleItem, name: 'sshd', disabled: true, content: 'SSH Server', onchange: 'updateConfiguration'},
                {kind: ToggleItem, name: 'blockUpdates', disabled: true, content: 'Block system updates', onchange: 'updateConfiguration'},
                {
                  kind: TooltipDecorator, components: [
                    {kind: ToggleItem, name: 'autoUpdate', disabled: true, content: 'Auto-update apps', onchange: 'updateAutoUpdate'},
                    {
                      kind: Tooltip, position: 'right bottom', components: [
                        {content: 'Automatically updates installed Homebrew apps in the background when the TV is idle. Use each app\'s details page to skip auto-updates for specific apps.', uppercase: false, style: 'width: 30rem; white-space: normal'}
                      ]
                    },
                  ], style: 'width: 100%',
                },
                {
                  kind: TooltipDecorator, components: [
                    {kind: ToggleItem, name: 'failsafe', disabled: true, content: 'Failsafe mode', onchange: 'updateConfiguration'},
                    {
                      kind: Tooltip, position: 'right bottom', components: [
                        {content: 'This disables all early system modifications and leaves recovery telnet running. Gets automatically tripped in case of a reboot/crash during early system startup.', uppercase: false, style: 'width: 30rem; white-space: normal'}
                      ]
                    },
                  ], style: 'width: 100%',
                },
                {kind: Divider, content: 'System information'},
                {
                  kind: LabeledTextItem,
                  name: 'version',
                  label: 'webosbrew version',
                  text: 'unknown',
                  ontap: 'versionTap',
                },
                {
                  kind: LabeledTextItem,
                  label: 'Root status',
                  text: 'unknown',
                  name: 'rootStatus',
                  disabled: true,
                },
                {
                  kind: LabeledTextItem,
                  label: 'System reboot',
                  text: 'Configuration changes require a system reboot to apply.',
                  ontap: 'reboot',
                },
              ],
              classes: 'moon-6h',
            },
            {
              components: [
                {kind: Divider, content: 'Repositories'},
                {kind: ToggleItem, content: 'https://repo.webosbrew.org - Default repository', checked: true, name: 'enableDefault', ontap: 'saveRepositories'},
                {kind: ToggleItem, content: 'https://repo.webosbrew.org - Extra non-free software', checked: false, name: 'enableNonfree', ontap: 'saveRepositories'},
                {
                  kind: DataRepeater, name: 'extraRepositories',
                  components: [
                    {
                      components: [
                        {
                          kind: Item, mixins: [ItemOverlaySupport], components: [
                            {kind: MarqueeText, content: 'https://repo.webosbrew.org/api/', name: 'repoURL'}
                          ], endingComponents: [
                            {kind: Icon, icon: 'trash', small: true}
                          ],
                        },
                      ],
                      bindings: [
                        {from: 'model.url', to: '$.repoURL.content'},
                      ],
                      ontap: 'repoClicked',
                    },
                  ],
                },
                {kind: Item, content: 'Add repository', centered: true, style: 'margin-top: 3rem', ontap: 'showRepoAddDialog'},
              ],
              classes: 'moon-16h',
            }
          ]
        }
      ]
    },
    {kind: Popup, name: 'errorPopup', content: 'An error occured while downloading repository.', allowHtml: true, modal: true, allowBackKey: true},
    {kind: LunaService, name: 'getConfiguration', service: 'luna://org.webosbrew.hbchannel.service', method: 'getConfiguration', onResponse: 'onGetConfiguration', onError: 'onGetConfiguration'},
    {kind: LunaService, name: 'setConfiguration', service: 'luna://org.webosbrew.hbchannel.service', method: 'setConfiguration', onResponse: 'onSetConfiguration', onError: 'onSetConfiguration'},
    {kind: LunaService, name: 'getAutoUpdateConfig', service: 'luna://org.webosbrew.hbchannel.service', method: 'getAutoUpdateConfig', onResponse: 'onGetAutoUpdateConfig', onError: 'onGetAutoUpdateConfig'},
    {kind: LunaService, name: 'setAutoUpdateConfig', service: 'luna://org.webosbrew.hbchannel.service', method: 'setAutoUpdateConfig', onResponse: 'onSetAutoUpdateConfig', onError: 'onSetAutoUpdateConfig'},
    {kind: LunaService, name: 'reboot', service: 'luna://org.webosbrew.hbchannel.service', method: 'reboot'},
    {
      name: 'repoAddDialog',
      kind: Dialog,
      title: 'Add repository',
      subTitle: 'Enter repository URL:',
      message: [
        {kind: InputDecorator, components: [
          {kind: Input, placeholder: 'https://...', type: 'url', name: 'repositoryDialogURL', style: 'width: 100%'},
        ], style: 'width: 100%; margin-bottom: 1em'},
      ],
      components: [
        {kind: Button, content: 'Add repository', ontap: 'addRepositorySubmit'},
      ]
    }
  ],

  // This is set when processing addRepository launchMode
  templateAddRepository: null,
  extraRepositories: null, //  new Collection([{url: 'test1'}, {url: 'test2'}]),

  rootTextStatus: 'pending...',
  rootIsActive: false,
  telnetEnabled: false,
  sshdEnabled: false,
  blockUpdates: false,
  autoUpdateEnabled: false,
  _lastAutoUpdateEnabled: false,
  _autoUpdateLoaded: false,
  failsafe: false,
  rebootRequired: false,

  bindings: [
    {from: "rootTextStatus", to: '$.rootStatus.text'},
    {from: "rootIsActive", to: '$.telnet.disabled', transform: not},
    {from: "rootIsActive", to: '$.sshd.disabled', transform: not},
    {from: "rootIsActive", to: '$.blockUpdates.disabled', transform: not},
    {from: "rootIsActive", to: '$.autoUpdate.disabled', transform: not},
    {from: "rootIsActive", to: '$.failsafe.disabled', transform: not},
    {from: "rootIsActive", to: '$.reboot.disabled', transform: not},
    {from: "telnetEnabled", to: '$.telnet.checked', oneWay: false},
    {from: "sshdEnabled", to: '$.sshd.checked', oneWay: false},
    {from: "blockUpdates", to: '$.blockUpdates.checked', oneWay: false},
    {from: "autoUpdateEnabled", to: '$.autoUpdate.checked', oneWay: false},
    {from: "failsafe", to: "$.failsafe.checked", oneWay: false},
    {from: "extraRepositories", to: "$.extraRepositories.collection"},
  ],

  create: function () {
    this.inherited(arguments);
    this.$.getConfiguration.send({});
    this.$.getAutoUpdateConfig.send({});

    var repositoriesConfig = ConfigUtils.getConfig();

    this.set('extraRepositories', new Collection(repositoriesConfig.repositories));
    this.$.enableDefault.set('checked', !repositoriesConfig.disableDefault);
    this.$.enableNonfree.set('checked', repositoriesConfig.enableNonfree);

    global.webOS.fetchAppInfo((function (info) {
      this.$.version.set('text', info.version);
    }).bind(this));
  },
  transitionFinished: function (evt) {
    if (!evt.isOffscreen) {
      console.info('Transition finish in settings!');
      if (this.templateAddRepository !== null) {
        this.$.repoAddDialog.show();
        this.$.repoAddDialog.$.message.$.repositoryDialogURL.set('value', this.templateAddRepository);
      }
    }
  },
  repoClicked: function (sender, evt) {
    console.info(evt, evt.model);
    this.extraRepositories.remove(evt.model);
    this.saveRepositories();
  },
  showRepoAddDialog: function (sender, evt) {
    this.$.repoAddDialog.show();
  },
  addRepositorySubmit: function (sender, evt) {
    console.info(this.$);
    var input = this.$.repoAddDialog.$.message.$.repositoryDialogURL;
    var url = input.getValue();
    console.info('Adding', url);
    this.extraRepositories.add([{
      url: url,
    }]);
    input.set('value', '');
    this.$.repoAddDialog.hide();
    this.saveRepositories();
  },
  saveRepositories: function (sender, evt) {
    var repos = [];
    for (var i = 0; i < this.extraRepositories.models.length; i++) {
      repos.push(this.extraRepositories.models[i]);
    }

    ConfigUtils.setConfig({
      repositories: repos,
      disableDefault: !this.$.enableDefault.get('checked'),
      enableNonfree: this.$.enableNonfree.get('checked'),
    });

    if (this.rootIsActive) {
      this.$.setAutoUpdateConfig.send({
        repositories: ConfigUtils.getRepositories(),
      });
    }
  },
  onGetConfiguration: function (sender, response) {
    console.info(sender, response);
    if (response.errorText) {
      this.set('rootTextStatus', response.errorText);
    } else {
      this.set('rootIsActive', response.root);
      this.set('rootTextStatus', response.root ? 'ok' : 'unelevated');
      this.set('telnetEnabled', !response.telnetDisabled);
      this.set('sshdEnabled', response.sshdEnabled);
      this.set('blockUpdates', response.blockUpdates);
      this.set('failsafe', response.failsafe);
    }
  },
  onSetConfiguration: function (sender, response) {
    if (response.errorText) {
      this.$.errorPopup.set('content', 'An error occurred during configuration change: ' + response.errorText);
      this.$.errorPopup.show();
    }
  },
  onGetAutoUpdateConfig: function (sender, response) {
    this._autoUpdateLoaded = false;
    if (response && response.config && typeof response.config.enabled === 'boolean') {
      this._lastAutoUpdateEnabled = response.config.enabled;
      this.set('autoUpdateEnabled', response.config.enabled);
    }
    this._autoUpdateLoaded = true;
  },
  onSetAutoUpdateConfig: function (sender, response) {
    if (response && response.errorText) {
      this._autoUpdateLoaded = false;
      this.set('autoUpdateEnabled', this._lastAutoUpdateEnabled);
      this._autoUpdateLoaded = true;
      this.$.errorPopup.set('content', 'An error occurred during auto-update configuration change: ' + response.errorText);
      this.$.errorPopup.show();
    } else if (response && response.config && typeof response.config.enabled === 'boolean') {
      this._lastAutoUpdateEnabled = response.config.enabled;
    }
  },
  updateAutoUpdate: function () {
    if (!this._autoUpdateLoaded || !this.rootIsActive) {
      return;
    }
    var enabled = Boolean(this.$.autoUpdate.get('checked'));
    this.$.setAutoUpdateConfig.send({
      enabled: enabled,
      repositories: ConfigUtils.getRepositories(),
    });
  },
  updateConfiguration: function () {
    this.set('rebootRequired', true);
    this.$.setConfiguration.send({
      telnetDisabled: !this.telnetEnabled,
      sshdEnabled: this.sshdEnabled,
      blockUpdates: this.blockUpdates,
      failsafe: this.failsafe,
    })
  },
  reboot: function () {
    this.$.reboot.send({reason: 'SwDownload'});
    this.$.errorPopup.set('content', 'Rebooting...');
    this.$.errorPopup.set('allowBackKey', false);
    this.$.errorPopup.set('spotlightModal', true);
    this.$.errorPopup.show();
  },
  versionTap: function (sender, evt) {
    var t = new Date().getTime();
    if (t - magic.t > 5000) magic.n = 0;
    magic.n += 1;
    magic.t = t;
    if (magic.n == 7) {
      magic.n = 0;
      this.$.errorPopup.set('content', 'hello world!');
      this.$.errorPopup.show();
    }
  },
});

