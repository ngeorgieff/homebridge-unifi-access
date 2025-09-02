/* Copyright(C) 2019-2025, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * access-gate-hub.ts: Gate hub device class for UniFi Access. //NG
 */
import type { AccessDeviceConfig, AccessEventDoorbellCancel, AccessEventDoorbellRing, AccessEventPacket } from "unifi-access";
import type { CharacteristicValue, PlatformAccessory } from "homebridge";
import { acquireService, validService } from "homebridge-plugin-utils";
import type { AccessController } from "./access-controller.js";
import { AccessDevice } from "./access-device.js";
import { AccessReservedNames } from "./access-types.js";

export class AccessGateHub extends AccessDevice {

  private _hkGateLockState: CharacteristicValue;
  private _hkSideDoorLockState: CharacteristicValue;
  private doorbellRingRequestId: string | null;
  private gatePosition: CharacteristicValue;
  private sideDoorPosition: CharacteristicValue;
  private lockDelayInterval: number | undefined;
  public uda: AccessDeviceConfig;

  // Create an instance.
  constructor(controller: AccessController, device: AccessDeviceConfig, accessory: PlatformAccessory) {

    super(controller, accessory);

    this.uda = device;
    this._hkGateLockState = this.gateOperatorState;
    this._hkSideDoorLockState = this.sideDoorLockState;
    this.gatePosition = this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
    this.sideDoorPosition = this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
    this.lockDelayInterval = this.getFeatureNumber("Hub.LockDelayInterval") ?? undefined;
    this.doorbellRingRequestId = null;

    // If we attempt to set the delay interval to something invalid, then assume we are using the default unlock behavior.
    if((this.lockDelayInterval !== undefined) && (this.lockDelayInterval < 0)) {

      this.lockDelayInterval = undefined;
    }

    this.configureHints();
    this.configureDevice();
  }

  // Configure device-specific settings for this device.
  protected configureHints(): boolean {

    // Configure our parent's hints.
    super.configureHints();

    this.hints.hasDps = this.hasCapability([ "dps_alarm", "dps_mode_selectable", "dps_trigger_level" ]) && this.hasFeature("Hub.DPS");
    this.hints.logDoorbell = this.hasFeature("Log.Doorbell");
    this.hints.logDps = this.hasFeature("Log.DPS");
    this.hints.logLock = this.hasFeature("Log.Lock");

    return true;
  }

  // Initialize and configure the gate hub accessory for HomeKit.
  private configureDevice(): boolean {

    this._hkGateLockState = this.gateOperatorState;
    this._hkSideDoorLockState = this.sideDoorLockState;

    // Clean out the context object in case it's been polluted somehow.
    this.accessory.context = {};
    this.accessory.context.mac = this.uda.mac;
    this.accessory.context.controller = this.controller.uda.host.mac;

    if(this.lockDelayInterval === undefined) {

      this.log.info("The gate operator will operate for five seconds when triggered in HomeKit.");
    } else {

      this.log.info("The gate operator will remain active %s after being triggered in HomeKit.",
        this.lockDelayInterval === 0 ? "indefinitely" : "for " + this.lockDelayInterval.toString() + " minutes");
    }

    // Configure accessory information.
    this.configureInfo();

    // Configure the gate operator (primary lock mechanism).
    this.configureGateOperator();
    this.configureGateOperatorTrigger();

    // Configure the side door lock (if available).
    this.configureSideDoorLock();
    this.configureSideDoorLockTrigger();

    // Configure the doorbell (if available).
    this.configureDoorbell();
    this.configureDoorbellTrigger();

    // Configure position sensors.
    this.configureGatePositionSensor();
    this.configureSideDoorPositionSensor();

    // Configure motion detection if available.
    this.configureMotionSensor(this.hasCapability("motion") && this.hasFeature("Motion.Sensor"));

    // Configure MQTT services.
    this.configureMqtt();

    // Listen for events.
    this.controller.events.on(this.uda.unique_id, this.listeners[this.uda.unique_id] = this.eventHandler.bind(this));
    this.controller.events.on("access.remote_view", this.listeners["access.remote_view"] = this.eventHandler.bind(this));
    this.controller.events.on("access.remote_view.change", this.listeners["access.remote_view.change"] = this.eventHandler.bind(this));

    return true;
  }

  // Configure the gate operator (main gate control) for HomeKit.
  private configureGateOperator(): boolean {

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.LockMechanism, this.accessoryName + " Gate");

    if(!service) {

      this.log.error("Unable to add the gate operator.");

      return false;
    }

    // Return the gate operator state.
    service.getCharacteristic(this.hap.Characteristic.LockCurrentState)?.onGet(() => this.hkGateLockState);

    service.getCharacteristic(this.hap.Characteristic.LockTargetState)?.onSet(async (value: CharacteristicValue) => {

      if(!(await this.gateOperatorCommand(value === this.hap.Characteristic.LockTargetState.SECURED))) {

        // Revert our target state.
        setTimeout(() => service.updateCharacteristic(this.hap.Characteristic.LockTargetState, !value), 50);
      }

      service.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.hkGateLockState);
    });

    // Initialize the gate operator.
    this._hkGateLockState = -1;
    service.displayName = this.accessoryName + " Gate";
    service.updateCharacteristic(this.hap.Characteristic.Name, this.accessoryName + " Gate");
    this.hkGateLockState = this.gateOperatorState;

    service.setPrimaryService(true);

    return true;
  }

  // Configure the side door lock for HomeKit.
  private configureSideDoorLock(): boolean {

    // Only configure if the side door lock capability exists and is enabled.
    if(!validService(this.accessory, this.hap.Service.LockMechanism, this.hasFeature("Hub.SideDoor.Lock"), AccessReservedNames.LOCK_SIDE_DOOR)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.LockMechanism, this.accessoryName + " Side Door", 
      AccessReservedNames.LOCK_SIDE_DOOR, () => this.log.info("Enabling the side door lock."));

    if(!service) {

      this.log.error("Unable to add the side door lock.");

      return false;
    }

    // Return the side door lock state.
    service.getCharacteristic(this.hap.Characteristic.LockCurrentState)?.onGet(() => this.hkSideDoorLockState);

    service.getCharacteristic(this.hap.Characteristic.LockTargetState)?.onSet(async (value: CharacteristicValue) => {

      if(!(await this.sideDoorLockCommand(value === this.hap.Characteristic.LockTargetState.SECURED))) {

        // Revert our target state.
        setTimeout(() => service.updateCharacteristic(this.hap.Characteristic.LockTargetState, !value), 50);
      }

      service.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.hkSideDoorLockState);
    });

    // Initialize the side door lock.
    this._hkSideDoorLockState = -1;
    service.displayName = this.accessoryName + " Side Door";
    service.updateCharacteristic(this.hap.Characteristic.Name, this.accessoryName + " Side Door");
    this.hkSideDoorLockState = this.sideDoorLockState;

    return true;
  }

  // Configure the doorbell service for HomeKit.
  private configureDoorbell(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.Doorbell, this.hasCapability("door_bell") && this.hasFeature("Hub.Doorbell"))) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.Doorbell, this.accessoryName, undefined, () => this.log.info("Enabling the doorbell."));

    if(!service) {

      this.log.error("Unable to add the doorbell.");

      return false;
    }

    return true;
  }

  // Configure the gate position sensor for HomeKit.
  private configureGatePositionSensor(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.ContactSensor, this.hasCapability("dps_alarm") && this.hasFeature("Hub.Gate.Position"), 
      AccessReservedNames.CONTACT_GATE_POSITION)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.ContactSensor, this.accessoryName + " Gate Position",
      AccessReservedNames.CONTACT_GATE_POSITION, () => this.log.info("Enabling the gate position sensor."));

    if(!service) {

      this.log.error("Unable to add the gate position sensor.");

      return false;
    }

    // Initialize the sensor.
    service.updateCharacteristic(this.hap.Characteristic.ContactSensorState, this.gatePosition);

    return true;
  }

  // Configure the side door position sensor for HomeKit.
  private configureSideDoorPositionSensor(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.ContactSensor, this.hasCapability("dps_alarm") && this.hasFeature("Hub.SideDoor.Position"), 
      AccessReservedNames.CONTACT_SIDE_DOOR_POSITION)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.ContactSensor, this.accessoryName + " Side Door Position",
      AccessReservedNames.CONTACT_SIDE_DOOR_POSITION, () => this.log.info("Enabling the side door position sensor."));

    if(!service) {

      this.log.error("Unable to add the side door position sensor.");

      return false;
    }

    // Initialize the sensor.
    service.updateCharacteristic(this.hap.Characteristic.ContactSensorState, this.sideDoorPosition);

    return true;
  }

  // Configure a switch to manually trigger a doorbell ring event for HomeKit.
  private configureDoorbellTrigger(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.Switch, this.hasCapability("door_bell") && this.hasFeature("Hub.Doorbell.Trigger"),
      AccessReservedNames.SWITCH_DOORBELL_TRIGGER)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.Switch, this.accessoryName + " Doorbell Trigger",
      AccessReservedNames.SWITCH_DOORBELL_TRIGGER, () => this.log.info("Enabling the doorbell automation trigger."));

    if(!service) {

      this.log.error("Unable to add the doorbell automation trigger.");

      return false;
    }

    // Trigger the doorbell.
    service.getCharacteristic(this.hap.Characteristic.On)?.onGet(() => this.doorbellRingRequestId !== null);

    // The state isn't really user-triggerable. We have no way, currently, to trigger a ring event on the hub.
    service.getCharacteristic(this.hap.Characteristic.On)?.onSet(() => {

      setTimeout(() => service.updateCharacteristic(this.hap.Characteristic.On, this.doorbellRingRequestId !== null), 50);
    });

    // Initialize the switch.
    service.updateCharacteristic(this.hap.Characteristic.ConfiguredName, this.accessoryName + " Doorbell Trigger");
    service.updateCharacteristic(this.hap.Characteristic.On, false);

    return true;
  }

  // Configure a switch to automate gate operator events in HomeKit.
  private configureGateOperatorTrigger(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.Switch, this.hasFeature("Hub.Gate.Trigger"), AccessReservedNames.SWITCH_GATE_TRIGGER)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.Switch, this.accessoryName + " Gate Trigger",
      AccessReservedNames.SWITCH_GATE_TRIGGER, () => this.log.info("Enabling the gate automation trigger."));

    if(!service) {

      this.log.error("Unable to add the gate automation trigger.");

      return false;
    }

    // Trigger the gate operator.
    service.getCharacteristic(this.hap.Characteristic.On)?.onGet(() => this.hkGateLockState !== this.hap.Characteristic.LockCurrentState.SECURED);

    service.getCharacteristic(this.hap.Characteristic.On)?.onSet(async (value: CharacteristicValue) => {

      // If we are on, we trigger the gate to open. If we are off, we trigger the gate to close (if supported).
      if(!(await this.gateOperatorCommand(!value))) {

        // Revert our state.
        setTimeout(() => service.updateCharacteristic(this.hap.Characteristic.On, !value), 50);
      }
    });

    // Initialize the switch.
    service.updateCharacteristic(this.hap.Characteristic.ConfiguredName, this.accessoryName + " Gate Trigger");
    service.updateCharacteristic(this.hap.Characteristic.On, false);

    return true;
  }

  // Configure a switch to automate side door lock events in HomeKit.
  private configureSideDoorLockTrigger(): boolean {

    // Validate whether we should have this service enabled.
    if(!validService(this.accessory, this.hap.Service.Switch, this.hasFeature("Hub.SideDoor.Lock.Trigger"), AccessReservedNames.SWITCH_SIDE_DOOR_LOCK_TRIGGER)) {

      return false;
    }

    // Acquire the service.
    const service = acquireService(this.hap, this.accessory, this.hap.Service.Switch, this.accessoryName + " Side Door Lock Trigger",
      AccessReservedNames.SWITCH_SIDE_DOOR_LOCK_TRIGGER, () => this.log.info("Enabling the side door lock automation trigger."));

    if(!service) {

      this.log.error("Unable to add the side door lock automation trigger.");

      return false;
    }

    // Trigger the side door lock.
    service.getCharacteristic(this.hap.Characteristic.On)?.onGet(() => this.hkSideDoorLockState !== this.hap.Characteristic.LockCurrentState.SECURED);

    service.getCharacteristic(this.hap.Characteristic.On)?.onSet(async (value: CharacteristicValue) => {

      // If we are on, we are in an unlocked state. If we are off, we are in a locked state.
      if(!(await this.sideDoorLockCommand(!value))) {

        // Revert our state.
        setTimeout(() => service.updateCharacteristic(this.hap.Characteristic.On, !value), 50);
      }
    });

    // Initialize the switch.
    service.updateCharacteristic(this.hap.Characteristic.ConfiguredName, this.accessoryName + " Side Door Lock Trigger");
    service.updateCharacteristic(this.hap.Characteristic.On, false);

    return true;
  }

  // Configure MQTT capabilities of this gate hub.
  private configureMqtt(): boolean {

    const gateService = this.accessory.getService(this.hap.Service.LockMechanism);
    const sideDoorService = this.accessory.getServiceById(this.hap.Service.LockMechanism, AccessReservedNames.LOCK_SIDE_DOOR);

    if(!gateService) {

      return false;
    }

    // MQTT doorbell status.
    this.controller.mqtt?.subscribeGet(this.id, "doorbell", "Doorbell ring", () => {

      return this.doorbellRingRequestId !== null ? "true" : "false";
    });

    // MQTT gate position status.
    this.controller.mqtt?.subscribeGet(this.id, "gate/position", "Gate position sensor", () => {

      switch(this.gatePosition) {

        case this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED:

          return "closed";

        case this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED:

          return "open";

        default:

          return "unknown";
      }
    });

    // MQTT side door position status.
    this.controller.mqtt?.subscribeGet(this.id, "sidedoor/position", "Side door position sensor", () => {

      switch(this.sideDoorPosition) {

        case this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED:

          return "closed";

        case this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED:

          return "open";

        default:

          return "unknown";
      }
    });

    // MQTT gate operator status.
    this.controller.mqtt?.subscribeGet(this.id, "gate", "Gate operator", () => {

      switch(this.hkGateLockState) {

        case this.hap.Characteristic.LockCurrentState.SECURED:

          return "closed";

        case this.hap.Characteristic.LockCurrentState.UNSECURED:

          return "open";

        default:

          return "unknown";
      }
    });

    // MQTT gate operator control.
    this.controller.mqtt?.subscribeSet(this.id, "gate", "Gate operator", (value: string) => {

      switch(value) {

        case "open":

          void this.gateOperatorCommand(false);

          break;

        case "close":

          void this.gateOperatorCommand(true);

          break;

        case "toggle":

          void this.gateOperatorCommand(this.hkGateLockState === this.hap.Characteristic.LockCurrentState.SECURED);

          break;

        default:

          this.log.error("MQTT: Unknown gate operator command received: %s.", value);

          break;
      }
    });

    // MQTT side door lock status (if available).
    if(sideDoorService) {

      this.controller.mqtt?.subscribeGet(this.id, "sidedoor/lock", "Side door lock", () => {

        switch(this.hkSideDoorLockState) {

          case this.hap.Characteristic.LockCurrentState.SECURED:

            return "true";

          case this.hap.Characteristic.LockCurrentState.UNSECURED:

            return "false";

          default:

            return "unknown";
        }
      });

      // MQTT side door lock control.
      this.controller.mqtt?.subscribeSet(this.id, "sidedoor/lock", "Side door lock", (value: string) => {

        switch(value) {

          case "true":

            void this.sideDoorLockCommand(true);

            break;

          case "false":

            void this.sideDoorLockCommand(false);

            break;

          default:

            this.log.error("MQTT: Unknown side door lock command received: %s.", value);

            break;
        }
      });
    }

    return true;
  }

  // Utility function to execute gate operator commands.
  private async gateOperatorCommand(isClosing: boolean): Promise<boolean> {

    const action = isClosing ? "close" : "open";

    // If we're not online, we're done.
    if(!this.isOnline) {

      this.log.error("Unable to %s gate. Device is offline.", action);

      return false;
    }

    // For now, we use the unlock API for gate operations. 
    // The gate hub operates differently - unlocking triggers the gate operator.
    if(!(await this.controller.udaApi.unlock(this.uda, isClosing ? 0 : undefined))) {

      this.log.error("Unable to %s gate.", action);

      return false;
    }

    return true;
  }

  // Utility function to execute side door lock commands.
  private async sideDoorLockCommand(isLocking: boolean): Promise<boolean> {

    const action = isLocking ? "lock" : "unlock";

    // Only allow relocking if we are able to do so.
    if((this.lockDelayInterval === undefined) && isLocking) {

      this.log.error("Unable to manually relock side door when the lock relay is configured to the default settings.");

      return false;
    }

    // If we're not online, we're done.
    if(!this.isOnline) {

      this.log.error("Unable to %s side door. Device is offline.", action);

      return false;
    }

    // Execute the action. For side door, we use standard unlock API with timing.
    if(!(await this.controller.udaApi.unlock(this.uda, (this.lockDelayInterval === undefined) ? undefined : (isLocking ? 0 : Infinity)))) {

      this.log.error("Unable to %s side door.", action);

      return false;
    }

    return true;
  }

  // Return the current HomeKit gate operator state that we are tracking for this hub.
  private get hkGateLockState(): CharacteristicValue {

    return this._hkGateLockState;
  }

  // Set the current HomeKit gate operator state for this hub.
  private set hkGateLockState(value: CharacteristicValue) {

    // If nothing is changed, we're done.
    if(this.hkGateLockState === value) {

      return;
    }

    // Update the gate operator state.
    this._hkGateLockState = value;

    // Retrieve the gate operator service.
    const gateService = this.accessory.getService(this.hap.Service.LockMechanism);

    if(!gateService) {

      return;
    }

    // Update the state in HomeKit.
    gateService.updateCharacteristic(this.hap.Characteristic.LockTargetState, this.hkGateLockState === this.hap.Characteristic.LockCurrentState.UNSECURED ?
      this.hap.Characteristic.LockTargetState.UNSECURED : this.hap.Characteristic.LockTargetState.SECURED);
    gateService.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.hkGateLockState);
    this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_GATE_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On,
      this.hkGateLockState !== this.hap.Characteristic.LockCurrentState.SECURED);
  }

  // Return the current HomeKit side door lock state that we are tracking for this hub.
  private get hkSideDoorLockState(): CharacteristicValue {

    return this._hkSideDoorLockState;
  }

  // Set the current HomeKit side door lock state for this hub.
  private set hkSideDoorLockState(value: CharacteristicValue) {

    // If nothing is changed, we're done.
    if(this.hkSideDoorLockState === value) {

      return;
    }

    // Update the side door lock state.
    this._hkSideDoorLockState = value;

    // Retrieve the side door lock service.
    const sideDoorService = this.accessory.getServiceById(this.hap.Service.LockMechanism, AccessReservedNames.LOCK_SIDE_DOOR);

    if(!sideDoorService) {

      return;
    }

    // Update the state in HomeKit.
    sideDoorService.updateCharacteristic(this.hap.Characteristic.LockTargetState, this.hkSideDoorLockState === this.hap.Characteristic.LockCurrentState.UNSECURED ?
      this.hap.Characteristic.LockTargetState.UNSECURED : this.hap.Characteristic.LockTargetState.SECURED);
    sideDoorService.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.hkSideDoorLockState);
    this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_SIDE_DOOR_LOCK_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On,
      this.hkSideDoorLockState !== this.hap.Characteristic.LockCurrentState.SECURED);
  }

  // Return the current state of the gate operator on the hub.
  private get gateOperatorState(): CharacteristicValue {

    // For gate hubs, we need to check the gate operator relay state.
    // The exact relay type may need to be adjusted based on the actual API response.
    const gateRelay = this.uda.configs?.find(x => x.key === "output_gate_operator" || x.key === "gate_operator_state");

    return ((gateRelay?.value === "off") ? this.hap.Characteristic.LockCurrentState.SECURED : this.hap.Characteristic.LockCurrentState.UNSECURED) ??
      this.hap.Characteristic.LockCurrentState.UNKNOWN;
  }

  // Return the current state of the side door lock on the hub.
  private get sideDoorLockState(): CharacteristicValue {

    // For side door, we check the side door lock relay state.
    const sideDoorRelay = this.uda.configs?.find(x => x.key === "output_side_door_lock" || x.key === "side_door_lock_state");

    return ((sideDoorRelay?.value === "off") ? this.hap.Characteristic.LockCurrentState.SECURED : this.hap.Characteristic.LockCurrentState.UNSECURED) ??
      this.hap.Characteristic.LockCurrentState.UNKNOWN;
  }

  // Return the current state of the gate position sensor.
  private get gatePositionState(): CharacteristicValue {

    // Check gate position sensor state.
    const gatePositionSensor = this.uda.configs?.find(x => x.key === "input_gate_position" || x.key === "gate_position_state");

    return (gatePositionSensor?.value === "on") ? this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED :
      this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
  }

  // Return the current state of the side door position sensor.
  private get sideDoorPositionState(): CharacteristicValue {

    // Check side door position sensor state.
    const sideDoorPositionSensor = this.uda.configs?.find(x => x.key === "input_side_door_position" || x.key === "side_door_position_state");

    return (sideDoorPositionSensor?.value === "on") ? this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED :
      this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
  }

  // Utility to validate gate hub capabilities.
  private hasCapability(capability: string | string[]): boolean {

    return Array.isArray(capability) ? capability.some(c => this.uda?.capabilities?.includes(c)) : this.uda?.capabilities?.includes(capability);
  }

  // Handle gate hub-related events.
  private eventHandler(packet: AccessEventPacket): void {

    switch(packet.event) {

      case "access.data.device.remote_unlock":

        // Process an Access unlock event for gate or side door.
        // For gate hubs, this could affect either the gate or side door.
        this.hkGateLockState = this.hap.Characteristic.LockCurrentState.UNSECURED;

        // Publish to MQTT, if configured to do so.
        this.controller.mqtt?.publish(this.id, "gate", "open");

        if(this.hints.logLock) {

          this.log.info("Gate opened.");
        }

        break;

      case "access.data.device.update":

        // Process a gate operator update event if our state has changed.
        if(this.gateOperatorState !== this.hkGateLockState) {

          this.hkGateLockState = this.gateOperatorState;

          this.controller.mqtt?.publish(this.id, "gate", this.hkGateLockState === this.hap.Characteristic.LockCurrentState.SECURED ? "closed" : "open");

          if(this.hints.logLock) {

            this.log.info("Gate %s.", this.hkGateLockState === this.hap.Characteristic.LockCurrentState.SECURED ? "closed" : "opened");
          }
        }

        // Process a side door lock update event if our state has changed.
        const sideDoorService = this.accessory.getServiceById(this.hap.Service.LockMechanism, AccessReservedNames.LOCK_SIDE_DOOR);
        
        if(sideDoorService && (this.sideDoorLockState !== this.hkSideDoorLockState)) {

          this.hkSideDoorLockState = this.sideDoorLockState;

          this.controller.mqtt?.publish(this.id, "sidedoor/lock", this.hkSideDoorLockState === this.hap.Characteristic.LockCurrentState.SECURED ? "true" : "false");

          if(this.hints.logLock) {

            this.log.info("Side door %s.", this.hkSideDoorLockState === this.hap.Characteristic.LockCurrentState.SECURED ? "locked" : "unlocked");
          }
        }

        // Process a gate position update event if our state has changed.
        if(this.gatePositionState !== this.gatePosition) {

          this.gatePosition = this.gatePositionState;

          // Update the gate position sensor.
          this.accessory.getServiceById(this.hap.Service.ContactSensor, AccessReservedNames.CONTACT_GATE_POSITION)
            ?.updateCharacteristic(this.hap.Characteristic.ContactSensorState, this.gatePosition);

          // Publish to MQTT, if configured to do so.
          this.controller.mqtt?.publish(this.id, "gate/position", 
            (this.gatePosition === this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED) ? "closed" : "open");

          if(this.hints.logDps) {

            this.log.info("Gate position sensor %s.", 
              (this.gatePosition === this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED) ? "closed" : "open");
          }
        }

        // Process a side door position update event if our state has changed.
        if(this.sideDoorPositionState !== this.sideDoorPosition) {

          this.sideDoorPosition = this.sideDoorPositionState;

          // Update the side door position sensor.
          this.accessory.getServiceById(this.hap.Service.ContactSensor, AccessReservedNames.CONTACT_SIDE_DOOR_POSITION)
            ?.updateCharacteristic(this.hap.Characteristic.ContactSensorState, this.sideDoorPosition);

          // Publish to MQTT, if configured to do so.
          this.controller.mqtt?.publish(this.id, "sidedoor/position", 
            (this.sideDoorPosition === this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED) ? "closed" : "open");

          if(this.hints.logDps) {

            this.log.info("Side door position sensor %s.", 
              (this.sideDoorPosition === this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED) ? "closed" : "open");
          }
        }

        break;

      case "access.remote_view":

        // Process an Access ring event if we're the intended target.
        if(((packet.data as AccessEventDoorbellRing).connected_uah_id !== this.uda.unique_id) || !this.hasCapability("door_bell")) {

          break;
        }

        this.doorbellRingRequestId = (packet.data as AccessEventDoorbellRing).request_id;

        // Trigger the doorbell event in HomeKit.
        this.accessory.getService(this.hap.Service.Doorbell)?.getCharacteristic(this.hap.Characteristic.ProgrammableSwitchEvent)
          ?.sendEventNotification(this.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);

        // Update our doorbell trigger, if needed.
        this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_DOORBELL_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On, true);

        // Publish to MQTT, if configured to do so.
        this.controller.mqtt?.publish(this.id, "doorbell", "true");

        if(this.hints.logDoorbell) {

          this.log.info("Doorbell ring detected.");
        }

        break;

      case "access.remote_view.change":

        // Process the cancellation of an Access ring event if we're the intended target.
        if(this.doorbellRingRequestId !== (packet.data as AccessEventDoorbellCancel).remote_call_request_id) {

          break;
        }

        this.doorbellRingRequestId = null;

        // Update our doorbell trigger, if needed.
        this.accessory.getServiceById(this.hap.Service.Switch, AccessReservedNames.SWITCH_DOORBELL_TRIGGER)?.updateCharacteristic(this.hap.Characteristic.On, false);

        // Publish to MQTT, if configured to do so.
        this.controller.mqtt?.publish(this.id, "doorbell", "false");

        if(this.hints.logDoorbell) {

          this.log.info("Doorbell ring cancelled.");
        }

        break;

      default:

        break;
    }
  }
}