// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Curated Roblox client API catalog: the classes, methods, events, and
// properties LLMs most often need when writing Luau for Roblox experiences.
//
// This is an intentionally small, honest subset of the full engine API -
// not a reflection dump. Every entry below was checked against the Roblox
// Creator Hub reference docs (create.roblox.com/docs/reference/engine) or
// the well-known core surface (Instance traversal, Humanoid, remotes,
// services); members whose exact signatures could not be verified were
// omitted rather than guessed. For exhaustive per-class *properties* at
// runtime, see propertyCatalog.ts (ReflectionService-backed research data).
//
// Policy notes:
// - Members are normally the class's own notable members. Inherited members
//   are included only where a class would otherwise be nearly empty or the
//   member is the canonical way to use that class, and those summaries say
//   "Inherited from ..." explicitly (e.g. ReplicatedStorage, Frame).
// - Exception - the Instance entry is the root of the hierarchy and is kept
//   COMPLETE (every documented Instance method/property/event, plus the
//   PVInstance pivot methods every BasePart/Model has): apiGuard.ts treats
//   Instance members as valid on every non-datatype receiver, so a gap here
//   turns valid Luau into a false-positive typo warning (e.g. the old
//   "Unknown receiver: 'GetAttributes' looks like 'GetAttribute'"). Add the
//   real member rather than narrowing the guard.
// - Datatypes (CFrame, Vector3, UDim2, Color3) and Enum categories are
//   included as pseudo-classes so lookup/search behave uniformly.
// - Signatures are Luau-flavoured approximations of the documented
//   signatures; `...args: any` marks variadic remote arguments.

export type ApiMemberKind = "method" | "event" | "property";

export interface ApiMember {
  member: string;
  kind: ApiMemberKind;
  signature?: string;
  summary?: string;
}

export interface ApiClassEntry {
  className: string;
  members: ApiMember[];
}

export interface ApiSearchResult {
  className: string;
  member: string;
  kind: ApiMemberKind;
  signature?: string;
  summary?: string;
}

const M = (member: string, signature?: string, summary?: string): ApiMember => {
  const m: ApiMember = { member, kind: "method" };
  if (signature !== undefined) m.signature = signature;
  if (summary !== undefined) m.summary = summary;
  return m;
};
const P = (member: string, summary?: string): ApiMember => {
  const m: ApiMember = { member, kind: "property" };
  if (summary !== undefined) m.summary = summary;
  return m;
};
const E = (member: string, signature?: string, summary?: string): ApiMember => {
  const m: ApiMember = { member, kind: "event" };
  if (signature !== undefined) m.signature = signature;
  if (summary !== undefined) m.summary = summary;
  return m;
};

export const API_CATALOG: ApiClassEntry[] = [
  {
    className: "Instance",
    members: [
      M("GetFullName", "GetFullName(): string", "Full DataModel path of this instance, e.g. 'Workspace.Part'."),
      M("FindFirstChild", "FindFirstChild(childName: string, recursive?: boolean): Instance?", "First direct child with the given name, or nil."),
      M("FindFirstChildOfClass", "FindFirstChildOfClass(className: string): Instance?", "First direct child of the given class."),
      M("FindFirstChildWhichIsA", "FindFirstChildWhichIsA(className: string, recursive?: boolean): Instance?", "First direct child that is, or inherits from, the given class."),
      M("FindFirstDescendant", "FindFirstDescendant(name: string): Instance?", "First descendant at any depth with the given name, or nil."),
      M("QueryDescendants", "QueryDescendants(selector: string): {Instance}", "Selector search over descendants, e.g. 'Part', '#Name', '.Tag', '[$Attribute]', '[Anchored=false]', with >, >> and :not/:has combinators."),
      M("WaitForChild", "WaitForChild(childName: string, timeout?: number): Instance", "Yields until a child with the given name exists; preferred over FindFirstChild for replicated objects."),
      M("GetChildren", "GetChildren(): {Instance}", "All direct children, in hierarchy order."),
      M("GetDescendants", "GetDescendants(): {Instance}", "All descendants at every depth."),
      M("FindFirstAncestor", "FindFirstAncestor(name: string): Instance?", "Nearest ancestor with the given name."),
      M("FindFirstAncestorOfClass", "FindFirstAncestorOfClass(className: string): Instance?", "Nearest ancestor of the given class (or a subclass of it)."),
      M("FindFirstAncestorWhichIsA", "FindFirstAncestorWhichIsA(className: string): Instance?", "Nearest ancestor that is, or inherits from, the given class."),
      M("IsA", "IsA(className: string): boolean", "True if this instance is, or inherits from, the given class."),
      M("IsDescendantOf", "IsDescendantOf(ancestor: Instance): boolean", "True if the given instance is an ancestor of this one."),
      M("IsAncestorOf", "IsAncestorOf(descendant: Instance): boolean", "True if this instance is an ancestor of the given descendant."),
      M("Destroy", "Destroy(): ()", "Locks the instance, removes it from the hierarchy, and cleans up event connections."),
      M("Clone", "Clone(): Instance", "Shallow-copy-like duplicate of this instance and its descendants."),
      M("ClearAllChildren", "ClearAllChildren(): ()", "Destroys every direct child of this instance."),
      M("GetPivot", "GetPivot(): CFrame", "Inherited from PVInstance: the instance's pivot CFrame (BasePart, Model)."),
      M("PivotTo", "PivotTo(target: CFrame): ()", "Inherited from PVInstance: moves the instance so its pivot is at the target CFrame."),
      M("GetAttribute", "GetAttribute(name: string): any", "Value of a custom attribute, or nil if unset."),
      M("GetAttributes", "GetAttributes(): {[string]: any}", "Copy of all custom attributes on this instance as a name -> value table."),
      M("SetAttribute", "SetAttribute(name: string, value: any): ()", "Sets a custom attribute; setting nil removes it. Replicates like a property."),
      M("SetAttributes", "SetAttributes(attributes: {[string]: any}): ()", "Sets several custom attributes in one call; removing one still needs SetAttribute(name, nil)."),
      M("GetAttributeChangedSignal", "GetAttributeChangedSignal(name: string): RBXScriptSignal", "Signal that fires when the named attribute changes."),
      M("GetPropertyChangedSignal", "GetPropertyChangedSignal(property: string): RBXScriptSignal", "Signal that fires when the named property changes."),
      M("GetTags", "GetTags(): {string}", "Every CollectionService tag currently applied to this instance."),
      M("AddTag", "AddTag(tag: string): ()", "Applies a CollectionService tag to this instance."),
      M("RemoveTag", "RemoveTag(tag: string): ()", "Removes a CollectionService tag from this instance."),
      M("HasTag", "HasTag(tag: string): boolean", "Whether this instance currently has the given tag."),
      P("Name", "string - the instance's name."),
      P("Parent", "Instance? - the instance this one is parented to."),
      P("ClassName", "string - the class name (read-only)."),
      P("Archivable", "boolean - whether the instance is included by Clone() and saved with the place."),
      E("AncestryChanged", "(child: Instance, parent: Instance?)", "Fires when this instance's parent changes, or a descendant is reparented."),
      E("Changed", "(property: string)", "Legacy generic change signal; prefer GetPropertyChangedSignal or GetAttributeChangedSignal."),
      E("ChildAdded", "(child: Instance)", "Fires when a direct child is added."),
      E("ChildRemoved", "(child: Instance)", "Fires when a direct child is removed."),
      E("DescendantAdded", "(descendant: Instance)", "Fires when any descendant is added."),
      E("DescendantRemoving", "(descendant: Instance)", "Fires just before any descendant is removed."),
      E("AttributeChanged", "(name: string)", "Fires when any attribute on this instance changes."),
      E("Destroying", "()", "Fires just before the instance is destroyed."),
    ],
  },
  {
    className: "Player",
    members: [
      P("UserId", "number - the player's unique account id."),
      P("AccountAge", "number - days since the account was created."),
      P("DisplayName", "string - the player's display name."),
      P("Character", "Model? - the player's character model, if spawned."),
      P("CharacterAppearanceId", "number - user id whose avatar the character uses."),
      P("Team", "Team? - the Team this player belongs to."),
      P("TeamColor", "BrickColor - team colour used for Spawns and accessories."),
      P("Neutral", "boolean - whether the player is on no team."),
      P("RespawnLocation", "SpawnLocation? - spawn point used on respawn."),
      P("CameraMode", "Enum.CameraMode - whether the camera is classic, lock-first-person, etc."),
      P("CameraMinZoomDistance", "number - minimum camera zoom distance in studs."),
      P("CameraMaxZoomDistance", "number - maximum camera zoom distance in studs."),
      P("LocaleId", "string - the player's locale identifier."),
      M("Kick", "Kick(message?: string): ()", "Removes the player from the server (server-side)."),
      M("LoadCharacter", "LoadCharacter(): ()", "Loads/respawns the player's character (server-side)."),
      M("IsFriendsWith", "IsFriendsWith(userId: number): boolean", "Whether the player is friends with the given user."),
      E("CharacterAdded", "(character: Model)", "Fires when the player's character spawns."),
      E("CharacterRemoving", "(character: Model)", "Fires when the player's character is about to be removed."),
    ],
  },
  {
    className: "Humanoid",
    members: [
      P("Health", "number - current health, clamped to [0, MaxHealth]."),
      P("MaxHealth", "number - maximum health."),
      P("WalkSpeed", "number - maximum walk speed in studs per second (default 16)."),
      P("JumpPower", "number - upwards jump force when UseJumpPower is true (default 50)."),
      P("JumpHeight", "number - jump height in studs when UseJumpPower is false."),
      P("UseJumpPower", "boolean - whether JumpPower (true) or JumpHeight (false) drives jumping."),
      P("Jump", "boolean - set true to make the humanoid jump."),
      P("HipHeight", "number - height of the hips above the ground."),
      P("MaxSlopeAngle", "number - steepest slope (degrees) the humanoid can walk up."),
      P("AutoRotate", "boolean - whether the avatar turns toward its move direction."),
      P("PlatformStand", "boolean - freezes the humanoid in place."),
      P("Sit", "boolean - whether the humanoid is seated."),
      P("BreakJointsOnDeath", "boolean - whether joints break when the humanoid dies."),
      P("RequiresNeck", "boolean - whether breaking the neck joint kills the humanoid."),
      P("DisplayName", "string - name shown above the head."),
      P("RootPart", "BasePart? - the part the humanoid's physics root is attached to."),
      P("FloorMaterial", "Enum.Material - material of the ground under the humanoid (read-only)."),
      P("MoveDirection", "Vector3 - current intended move direction (read-only)."),
      P("WalkToPoint", "Vector3 - destination set by MoveTo (read-only)."),
      P("WalkToPart", "BasePart? - part being walked toward, set by MoveTo (read-only)."),
      M("TakeDamage", "TakeDamage(amount: number): ()", "Lowers Health by amount unless protected by a ForceField; negative amounts heal."),
      M("MoveTo", "MoveTo(location: Vector3, part?: Instance): ()", "Instructs the humanoid to walk to a position (and optionally track a part)."),
      M("Move", "Move(moveDirection: Vector3, relativeToCamera?: boolean): ()", "Sets the humanoid's move direction directly."),
      M("ChangeState", "ChangeState(state: Enum.HumanoidStateType): ()", "Forces the humanoid into a new state."),
      M("SetStateEnabled", "SetStateEnabled(state: Enum.HumanoidStateType, enabled: boolean): ()", "Enables or disables a humanoid state."),
      M("GetState", "GetState(): Enum.HumanoidStateType", "Current humanoid state."),
      M("LoadAnimation", "LoadAnimation(animation: Animation): AnimationTrack", "Plays an Animation on this humanoid and returns its AnimationTrack."),
      E("Died", "()", "Fires when the humanoid dies."),
      E("HealthChanged", "(health: number)", "Fires when Health changes; handler receives the new health."),
      E("StateChanged", "(oldState: Enum.HumanoidStateType, newState: Enum.HumanoidStateType)", "Fires when the humanoid state changes."),
      E("Running", "(speed: number)", "Fires every frame while moving; handler receives current speed."),
      E("Jumping", "(active: boolean)", "Fires when the humanoid starts or stops jumping."),
      E("FallingDown", "(active: boolean)", "Fires when the humanoid falls over or recovers (ragdoll-style)."),
      E("Landed", "(state: Enum.HumanoidStateType)", "Fires when the humanoid lands after falling."),
      E("MoveToFinished", "(reached: boolean)", "Fires when a MoveTo completes; reached is false on timeout/failure."),
    ],
  },
  {
    className: "BasePart",
    members: [
      P("Anchored", "boolean - anchored parts do not move under physics."),
      P("CanCollide", "boolean - whether the part collides physically."),
      P("CanTouch", "boolean - whether Touched/TouchEnded fire for this part."),
      P("CanQuery", "boolean - whether spatial queries can detect this part."),
      P("Transparency", "number - 0 = opaque, 1 = fully invisible."),
      P("Reflectance", "number - surface reflectiveness."),
      P("Material", "Enum.Material - surface material."),
      P("MaterialVariant", "string - named material variant."),
      P("BrickColor", "BrickColor - legacy colour property."),
      P("Color", "Color3 - part colour."),
      P("Size", "Vector3 - part size in studs."),
      P("CFrame", "CFrame - position and orientation in world space."),
      P("Position", "Vector3 - world position (derived from CFrame)."),
      P("Orientation", "Vector3 - euler angles in degrees (derived from CFrame)."),
      P("Rotation", "Vector3 - euler angles in degrees, synonym of Orientation."),
      P("AssemblyLinearVelocity", "Vector3 - linear velocity of the whole assembly."),
      P("AssemblyAngularVelocity", "Vector3 - rotational velocity of the whole assembly."),
      P("Massless", "boolean - part contributes no mass to its assembly."),
      P("CastShadow", "boolean - whether the part casts a shadow."),
      P("CollisionGroup", "string - physics collision group name."),
      M("GetTouchingParts", "GetTouchingParts(): {BasePart}", "Parts currently touching this part."),
      E("Touched", "(hit: BasePart)", "Fires when another part touches this part (throttled by the engine)."),
      E("TouchEnded", "(hit: BasePart)", "Fires when a part stops touching this part."),
    ],
  },
  {
    className: "Model",
    members: [
      P("PrimaryPart", "BasePart? - reference part for pivots and MoveTo."),
      P("WorldPivot", "CFrame - the model's pivot in world space."),
      P("LevelOfDetail", "Enum.ModelLevelOfDetail - streaming level-of-detail mode."),
      P("ModelStreamingMode", "Enum.ModelStreamingMode - how the model streams in."),
      M("PivotTo", "PivotTo(target: CFrame): ()", "Inherited from PVInstance: moves the whole model to a CFrame."),
      M("GetPivot", "GetPivot(): CFrame", "Inherited from PVInstance: the model's current pivot CFrame."),
      M("MoveTo", "MoveTo(location: Vector3): ()", "Moves the model so its pivot is at the given position."),
      M("ScaleTo", "ScaleTo(scale: number): ()", "Scales the model and all descendant parts by a factor."),
      M("GetExtentsSize", "GetExtentsSize(): Vector3", "Size of the model's bounding box."),
      M("GetBoundingBox", "GetBoundingBox(): (CFrame, Vector3)", "Bounding box of the model as a CFrame and size."),
    ],
  },
  {
    className: "Workspace",
    members: [
      P("Gravity", "number - gravitational acceleration in studs/s^2 (default 196.2)."),
      P("CurrentCamera", "Camera? - the client camera."),
      P("Terrain", "Terrain - the voxel terrain object."),
      P("DistributedGameTime", "number - seconds since server start, replicated to clients."),
      P("StreamingEnabled", "boolean - whether Replication streaming is enabled for the place."),
      P("FallenPartsDestroyHeight", "number - parts below this Y are destroyed."),
      M("Raycast", "Raycast(origin: Vector3, direction: Vector3, raycastParams?: RaycastParams): RaycastResult?", "Casts a ray; returns the hit result or nil."),
      M("GetPartBoundsInBox", "GetPartBoundsInBox(cframe: CFrame, size: Vector3, overlapParams?: OverlapParams): {BasePart}", "All parts overlapping an oriented box."),
      M("GetPartBoundsInRadius", "GetPartBoundsInRadius(position: Vector3, radius: number, overlapParams?: OverlapParams): {BasePart}", "All parts overlapping a sphere."),
      M("GetServerTimeNow", "GetServerTimeNow(): number", "UTC epoch time from the server, in seconds."),
    ],
  },
  {
    className: "Players",
    members: [
      P("CharacterAutoLoads", "boolean - whether characters load automatically on join/respawn."),
      P("LocalPlayer", "Player? - the local client player (client-side only)."),
      M("GetPlayers", "GetPlayers(): {Player}", "Array of all players in the server."),
      M("GetPlayerByUserId", "GetPlayerByUserId(userId: number): Player?", "Player with the given user id, or nil."),
      M("GetPlayerFromCharacter", "GetPlayerFromCharacter(character: Model): Player?", "Player whose character this model is, or nil."),
      E("PlayerAdded", "(player: Player)", "Fires when a player joins."),
      E("PlayerRemoving", "(player: Player)", "Fires when a player is about to leave."),
    ],
  },
  {
    className: "ReplicatedStorage",
    members: [
      M("FindFirstChild", "FindFirstChild(childName: string, recursive?: boolean): Instance?", "Inherited from Instance - the usual way to fetch RemoteEvents/RemoteFunctions placed here."),
      M("WaitForChild", "WaitForChild(childName: string, timeout?: number): Instance", "Inherited from Instance - yields until the named child replicates."),
      M("GetChildren", "GetChildren(): {Instance}", "Inherited from Instance - direct children of this service."),
    ],
  },
  {
    className: "StarterGui",
    members: [
      M("GetCoreGuiEnabled", "GetCoreGuiEnabled(coreGuiType: Enum.CoreGuiType): boolean", "Whether a CoreGui element is enabled (client-side)."),
      M("SetCoreGuiEnabled", "SetCoreGuiEnabled(coreGuiType: Enum.CoreGuiType, enabled: boolean): ()", "Enables or disables a CoreGui element (client-side)."),
      M("SetCore", "SetCore(parameterName: string, value: any): ()", "Sets core-script options such as 'TopbarEnabled' or chat callbacks (client-side)."),
    ],
  },
  {
    className: "StarterPlayer",
    members: [
      P("CharacterWalkSpeed", "number - default WalkSpeed for spawned characters (default 16)."),
      P("CharacterJumpPower", "number - default JumpPower for spawned characters (default 50)."),
      P("CharacterJumpHeight", "number - default JumpHeight for spawned characters."),
      P("CharacterUseJumpPower", "boolean - whether new characters use JumpPower instead of JumpHeight."),
    ],
  },
  {
    className: "Lighting",
    members: [
      P("Ambient", "Color3 - ambient light colour in shadowed areas."),
      P("Brightness", "number - overall lighting brightness."),
      P("ClockTime", "number - time of day in hours, [0, 24)."),
      P("TimeOfDay", "string - time of day as 'HH:MM:SS'; setting ClockTime is preferable."),
      P("ColorShift_Top", "Color3 - colour shifted toward the sky."),
      P("ColorShift_Bottom", "Color3 - colour shifted toward the ground."),
      P("FogColor", "Color3 - fog colour."),
      P("FogStart", "number - distance where fog begins."),
      P("FogEnd", "number - distance where fog fully covers objects."),
      P("GeographicLatitude", "number - latitude controlling sun/moon angles."),
      P("GlobalShadows", "boolean - whether shadows are rendered."),
      P("OutdoorAmbient", "Color3 - ambient light colour outdoors."),
      P("ShadowSoftness", "number - softness of shadows."),
      P("ExposureCompensation", "number - exposure adjustment in stops."),
    ],
  },
  {
    className: "TweenService",
    members: [
      M("Create", "Create(instance: Instance, tweenInfo: TweenInfo, propertyTable: {[string]: any}): Tween", "Creates a Tween interpolating the given properties toward their goal values."),
      M("GetValue", "GetValue(alpha: number, easingStyle: Enum.EasingStyle, easingDirection: Enum.EasingDirection): number", "Eased interpolation factor for a given alpha and easing style/direction."),
    ],
  },
  {
    className: "Tween",
    members: [
      M("Play", "Play(): ()", "Starts (or resumes) playback of the tween."),
      M("Pause", "Pause(): ()", "Pauses playback without firing Completed."),
      M("Cancel", "Cancel(): ()", "Stops the tween and fires Completed with PlaybackState.Cancelled."),
      P("PlaybackState", "Enum.PlaybackState - current playback state (read-only)."),
      P("TweenInfo", "TweenInfo - the configuration this Tween was created with (read-only)."),
      E("Completed", "(playbackState: Enum.PlaybackState)", "Fires when the tween finishes or is cancelled."),
    ],
  },
  {
    className: "RunService",
    members: [
      M("IsServer", "IsServer(): boolean", "True when running on the server."),
      M("IsClient", "IsClient(): boolean", "True when running on a client."),
      M("IsRunning", "IsRunning(): boolean", "True when a place is running (not in edit mode)."),
      M("IsStudio", "IsStudio(): boolean", "True when running inside Roblox Studio."),
      M("BindToRenderStep", "BindToRenderStep(name: string, priority: Enum.RenderPriority, functionToBind: (deltaTime: number) -> ()): ()", "Binds a function to run each frame at a render priority (client-side)."),
      M("UnbindFromRenderStep", "UnbindFromRenderStep(name: string): ()", "Removes a BindToRenderStep binding by name."),
      E("Heartbeat", "(deltaTime: number)", "Fires every frame after physics; fires on both client and server."),
      E("Stepped", "(deltaTime: number, stepTime: number)", "Fires every frame before physics."),
      E("RenderStepped", "(deltaTime: number)", "Fires every frame before rendering (client-side only)."),
    ],
  },
  {
    className: "UserInputService",
    members: [
      P("MouseBehavior", "Enum.MouseBehavior - mouse lock state (e.g. LockCurrentPosition)."),
      P("TouchEnabled", "boolean - whether touch input is available (read-only)."),
      P("KeyboardEnabled", "boolean - whether a keyboard is available (read-only)."),
      P("GamepadEnabled", "boolean - whether a gamepad is available (read-only)."),
      P("MouseEnabled", "boolean - whether a mouse is available (read-only)."),
      M("GetMouseLocation", "GetMouseLocation(): Vector2", "Current mouse position in viewport pixels."),
      M("IsKeyDown", "IsKeyDown(keyCode: Enum.KeyCode): boolean", "Whether the given keyboard key is currently held down."),
      M("IsMouseButtonPressed", "IsMouseButtonPressed(button: Enum.UserInputType): boolean", "Whether the given mouse button is currently pressed."),
      E("InputBegan", "(input: InputObject, gameProcessedEvent: boolean)", "Fires when an input begins; gameProcessedEvent is true if the CoreGui consumed it."),
      E("InputChanged", "(input: InputObject, gameProcessedEvent: boolean)", "Fires when an input changes (e.g. mouse movement)."),
      E("InputEnded", "(input: InputObject, gameProcessedEvent: boolean)", "Fires when an input ends."),
      E("MouseMoved", "(x: number, y: number)", "Fires when the mouse moves; handler receives viewport coordinates."),
    ],
  },
  {
    className: "HttpService",
    members: [
      M("GetAsync", "GetAsync(url: string): string", "GET request; returns the response body as a string (server-side, yields)."),
      M("PostAsync", "PostAsync(url: string, data: string, contentType?: Enum.HttpContentType): string", "POST request with a string body (server-side, yields)."),
      M("RequestAsync", "RequestAsync(options: {[string]: any}): {[string]: any}", "Flexible HTTP request via an options table (Url, Method, Headers, Body); returns a response table (server-side, yields)."),
      M("JSONEncode", "JSONEncode(value: any): string", "Serializes a Luau value to a JSON string."),
      M("JSONDecode", "JSONDecode(json: string): any", "Deserializes a JSON string to a Luau value."),
      M("GenerateGUID", "GenerateGUID(makeSequential?: boolean): string", "Generates a unique GUID string."),
      M("UrlEncode", "UrlEncode(value: string): string", "Percent-encodes a string for use in a URL."),
    ],
  },
  {
    className: "MarketplaceService",
    members: [
      M("PromptPurchase", "PromptPurchase(player: Player, assetId: number, equipIfPurchased?: boolean): ()", "Prompts the player to purchase a catalogue asset."),
      M("PromptProductPurchase", "PromptProductPurchase(player: Player, productId: number, equipIfPurchased?: boolean): ()", "Prompts the player to purchase a developer product."),
      M("GetProductInfoAsync", "GetProductInfoAsync(assetId: number, infoType?: Enum.InfoType): {[string]: any}", "Fetches catalogue/product info as a table (yields)."),
      M("PlayerOwnsAssetAsync", "PlayerOwnsAssetAsync(player: Player, assetId: number): boolean", "Whether the player's inventory contains the asset (yields, can throw)."),
      M("UserOwnsGamePassAsync", "UserOwnsGamePassAsync(userId: number, gamePassId: number): boolean", "Whether the given user owns a game pass (yields)."),
      P("ProcessReceipt", "Assign a callback function(receiptInfo) -> ProductPurchaseDecision to grant developer-product purchases (server-side)."),
      E("PromptPurchaseFinished", "(player: Player, assetId: number, purchased: boolean)", "Fires when a purchase prompt closes; purchased reports success."),
    ],
  },
  {
    className: "TeleportService",
    members: [
      M("TeleportAsync", "TeleportAsync(placeId: number, players: {Player}, teleportOptions?: TeleportOptions): TeleportAsyncResult?", "Teleports players to another place/server (server-side, yields)."),
      M("GetPlayerPlaceInstanceAsync", "GetPlayerPlaceInstanceAsync(userId: number): (boolean, string, number, string)", "Returns (inCurrentInstance, error, placeId, jobId) for a user (server-side, yields)."),
      M("TeleportToPlaceInstance", "TeleportToPlaceInstance(placeId: number, jobId: string, player: Player): ()", "Teleports a player to a specific server instance."),
    ],
  },
  {
    className: "PathfindingService",
    members: [
      M("CreatePath", "CreatePath(agentParameters?: {[string]: any}): Path", "Creates a Path with optional agent parameters (AgentRadius, AgentHeight, AgentCanJump, AgentCanClimb, WaypointSpacing, Costs)."),
      M("FindPathAsync", "FindPathAsync(start: Vector3, finish: Vector3): Path", "Finds a Path between two points using default agent parameters (yields)."),
    ],
  },
  {
    className: "Path",
    members: [
      P("Status", "Enum.PathStatus - result of the last ComputeAsync call."),
      M("ComputeAsync", "ComputeAsync(start: Vector3, finish: Vector3): ()", "Computes the path between two points (yields)."),
      M("GetWaypoints", "GetWaypoints(): {PathWaypoint}", "Ordered waypoints of the computed path."),
      E("Blocked", "(blockedWaypointIdx: number)", "Fires when a waypoint becomes blocked; recompute and check the index."),
      E("Unblocked", "(unblockedWaypointIdx: number)", "Fires when a previously blocked waypoint clears."),
    ],
  },
  {
    className: "PathWaypoint",
    members: [
      P("Position", "Vector3 - waypoint position in world space."),
      P("Action", "Enum.PathWaypointAction - action suggested at this waypoint (e.g. Jump)."),
    ],
  },
  {
    className: "Debris",
    members: [
      M("AddItem", "AddItem(item: Instance, lifetime?: number): ()", "Schedules an Instance to be destroyed after lifetime seconds (default 10) without yielding."),
      P("MaxItems", "number - deprecated, read-only cap (hardcoded to 1000)."),
    ],
  },
  {
    className: "SoundService",
    members: [
      P("AmbientReverb", "Enum.ReverbType - ambient reverb preset applied to sounds."),
      P("ListenerType", "Enum.ListenerType - which object the listener follows."),
      P("DopplerScale", "number - strength of the Doppler pitch effect."),
      P("RolloffScale", "number - scales 3D attenuation distances."),
      P("RespectFilteringEnabled", "boolean - whether client Play() calls replicate to other clients."),
      P("DistanceFactor", "number - scales distances used by 3D sound attenuation."),
      M("PlayLocalSound", "PlayLocalSound(sound: Sound): ()", "Plays a copy of a Sound on the local client only."),
    ],
  },
  {
    className: "TextService",
    members: [
      M("GetTextSize", "GetTextSize(text: string, fontSize: number, font: Enum.Font, frameSize: Vector2): Vector2", "Pixel size the text would occupy under the given formatting."),
      M("GetTextBoundsAsync", "GetTextBoundsAsync(params: GetTextBoundsParams): Vector2", "Text bounds using a Font object; may yield while the font loads."),
      M("FilterStringAsync", "FilterStringAsync(stringToFilter: string, fromUserId: number, textContext?: Enum.TextFilterContext): TextFilterResult", "Filters user text for a specific audience before display (yields, can throw)."),
    ],
  },
  {
    className: "CollectionService",
    members: [
      M("GetTagged", "GetTagged(tag: string): {Instance}", "All instances in the DataModel with the given tag."),
      M("AddTag", "AddTag(instance: Instance, tag: string): ()", "Applies a tag to an instance."),
      M("RemoveTag", "RemoveTag(instance: Instance, tag: string): ()", "Removes a tag from an instance."),
      M("HasTag", "HasTag(instance: Instance, tag: string): boolean", "Whether an instance has the given tag."),
      M("GetInstanceAddedSignal", "GetInstanceAddedSignal(tag: string): RBXScriptSignal", "Signal firing with each instance that gains the tag."),
      M("GetInstanceRemovedSignal", "GetInstanceRemovedSignal(tag: string): RBXScriptSignal", "Signal firing with each instance that loses the tag."),
      M("GetAllTags", "GetAllTags(): {string}", "Every tag currently applied anywhere in the DataModel."),
    ],
  },
  {
    className: "ScreenGui",
    members: [
      P("Enabled", "boolean - whether the GUI is visible."),
      P("ResetOnSpawn", "boolean - whether the GUI is recreated when the character respawns."),
      P("DisplayOrder", "number - rendering order relative to other ScreenGuis."),
      P("IgnoreGuiInset", "boolean - whether the GUI ignores the topbar inset."),
      P("ClipToDeviceSafeArea", "boolean - whether the GUI clips to the device safe area."),
    ],
  },
  {
    className: "TextLabel",
    members: [
      P("Text", "string - displayed text."),
      P("TextColor3", "Color3 - text colour."),
      P("TextSize", "number - font size in pixels."),
      P("TextScaled", "boolean - auto-shrink text to fit the label."),
      P("TextWrapped", "boolean - wrap text to multiple lines."),
      P("FontFace", "Font - font object used for the text."),
      P("RichText", "boolean - whether RichText markup is parsed."),
      P("TextTransparency", "number - 0 = opaque text, 1 = invisible."),
      P("TextStrokeTransparency", "number - transparency of the text outline."),
      P("TextStrokeColor3", "Color3 - colour of the text outline."),
      P("TextXAlignment", "Enum.TextXAlignment - horizontal alignment."),
      P("TextYAlignment", "Enum.TextYAlignment - vertical alignment."),
      P("LineHeight", "number - line spacing multiplier."),
      P("MaxVisibleGraphemes", "number - limits how many characters are drawn (typewriter effects)."),
      P("TextBounds", "Vector2 - rendered text size in pixels (read-only)."),
      P("ContentText", "string - text with RichText tags stripped (read-only)."),
    ],
  },
  {
    className: "TextButton",
    members: [
      P("Text", "string - displayed text."),
      P("TextColor3", "Color3 - text colour."),
      P("TextSize", "number - font size in pixels."),
      P("TextScaled", "boolean - auto-shrink text to fit the button."),
      P("TextWrapped", "boolean - wrap text to multiple lines."),
      P("FontFace", "Font - font object used for the text."),
      P("RichText", "boolean - whether RichText markup is parsed."),
      P("TextTransparency", "number - 0 = opaque text, 1 = invisible."),
      P("TextStrokeTransparency", "number - transparency of the text outline."),
      P("TextStrokeColor3", "Color3 - colour of the text outline."),
      P("TextXAlignment", "Enum.TextXAlignment - horizontal alignment."),
      P("TextYAlignment", "Enum.TextYAlignment - vertical alignment."),
      P("AutoButtonColor", "boolean - whether the button darkens on hover/press (inherited from GuiButton)."),
      E("MouseButton1Click", "()", "Fires when the left mouse button clicks the button."),
      E("MouseButton1Down", "()", "Fires when the left mouse button is pressed on the button."),
      E("MouseButton1Up", "()", "Fires when the left mouse button is released over the button."),
      E("MouseEnter", "()", "Fires when the mouse enters the button's bounds."),
      E("MouseLeave", "()", "Fires when the mouse leaves the button's bounds."),
    ],
  },
  {
    className: "ImageLabel",
    members: [
      P("Image", "string - ContentId of the image to display."),
      P("ImageColor3", "Color3 - tint applied to the image."),
      P("ImageTransparency", "number - 0 = opaque, 1 = invisible."),
      P("ImageRectOffset", "Vector2 - top-left corner of the sprite-sheet rect."),
      P("ImageRectSize", "Vector2 - size of the sprite-sheet rect."),
      P("ScaleType", "Enum.ScaleType - how the image fills the label (Stretch, Tile, Crop, Fit)."),
      P("SliceCenter", "Rect - nine-slice centre rect."),
      P("SliceScale", "number - scale of the nine-slice borders."),
      P("TileSize", "UDim2 - tile size when ScaleType is Tile."),
      P("IsLoaded", "boolean - whether the image asset has finished loading (read-only)."),
    ],
  },
  {
    className: "Frame",
    members: [
      P("Style", "Enum.FrameStyle - legacy built-in frame style."),
      P("BackgroundTransparency", "number - Inherited (GuiObject): 0 = opaque background."),
      P("Visible", "boolean - Inherited (GuiObject): whether the frame is shown."),
      P("Size", "UDim2 - Inherited (GuiObject): size in scale/offset."),
    ],
  },
  {
    className: "ScrollingFrame",
    members: [
      P("CanvasPosition", "Vector2 - current scroll offset in pixels."),
      P("CanvasSize", "UDim2 - size of the scrollable canvas."),
      P("AutomaticCanvasSize", "Enum.AutomaticSize - auto-size the canvas to its contents."),
      P("ScrollBarThickness", "number - scrollbar thickness in pixels."),
      P("ScrollBarImageColor3", "Color3 - scrollbar colour."),
      P("TopImage", "string - ContentId of the top scrollbar image."),
      P("BottomImage", "string - ContentId of the bottom scrollbar image."),
      P("ElasticBehavior", "Enum.ElasticBehavior - overscroll behaviour (Always, Never, WhenScrollable)."),
    ],
  },
  {
    className: "RemoteEvent",
    members: [
      M("FireServer", "FireServer(...args: any): ()", "Sends arguments from client to server (client-side)."),
      M("FireClient", "FireClient(player: Player, ...args: any): ()", "Sends arguments from server to one client."),
      M("FireAllClients", "FireAllClients(...args: any): ()", "Sends arguments from server to all clients."),
      E("OnServerEvent", "(player: Player, ...args: any)", "Fires on the server when a client fires this RemoteEvent."),
      E("OnClientEvent", "(...args: any)", "Fires on clients when the server fires this RemoteEvent."),
    ],
  },
  {
    className: "RemoteFunction",
    members: [
      M("InvokeServer", "InvokeServer(...args: any): any", "Calls the server handler and yields for its return value (client-side)."),
      M("InvokeClient", "InvokeClient(player: Player, ...args: any): any", "Calls one client's handler and yields for its return value."),
      P("OnServerInvoke", "Assign on the server: function(player, ...args) -> any. Called by InvokeServer."),
      P("OnClientInvoke", "Assign on the client: function(...args) -> any. Called by InvokeClient."),
    ],
  },
  {
    className: "BindableEvent",
    members: [
      M("Fire", "Fire(...args: any): ()", "Fires the BindableEvent on the same side of the client/server boundary."),
      E("Event", "(...args: any)", "Signal handlers connect to; receives Fire arguments."),
    ],
  },
  {
    className: "BindableFunction",
    members: [
      M("Invoke", "Invoke(...args: any): any", "Calls the bound handler and yields for its return value (same side only)."),
      P("OnInvoke", "Assign a callback function(...args) -> any; Invoke yields for its return."),
    ],
  },
  {
    className: "Tool",
    members: [
      P("RequiresHandle", "boolean - whether the tool needs a Handle part to work."),
      P("CanBeDropped", "boolean - whether the player can drop the tool."),
      P("ManualActivation", "boolean - when true, Activated only fires on explicit Activate() calls."),
      P("GripPos", "Vector3 - offset of the tool in the character's hand."),
      E("Activated", "(mouse: Mouse)", "Fires when the player activates the equipped tool."),
      E("Deactivated", "(mouse: Mouse)", "Fires when the player stops activating the tool."),
      E("Equipped", "(mouse: Mouse)", "Fires when the tool is equipped."),
      E("Unequipped", "(mouse: Mouse)", "Fires when the tool is unequipped."),
    ],
  },
  {
    className: "Animation",
    members: [
      P("AnimationId", "string - ContentId of the animation asset, e.g. 'rbxassetid://507766388'."),
    ],
  },
  {
    className: "AnimationTrack",
    members: [
      P("Animation", "Animation - the Animation this track plays (read-only)."),
      P("IsPlaying", "boolean - whether the track is currently playing (read-only)."),
      P("Looped", "boolean - whether playback loops."),
      P("PlaybackSpeed", "number - playback speed multiplier."),
      P("TimePosition", "number - current position in the animation, in seconds."),
      P("Length", "number - animation length in seconds (read-only)."),
      M("Play", "Play(fadeTime?: number, weight?: number, easingStyle?: Enum.EasingStyle): ()", "Starts playback, optionally fading in over fadeTime seconds."),
      M("Stop", "Stop(fadeTime?: number): ()", "Stops playback, optionally fading out over fadeTime seconds."),
      M("AdjustSpeed", "AdjustSpeed(speed: number): ()", "Sets the playback speed multiplier."),
      M("AdjustPosition", "AdjustPosition(position: number): ()", "Seeks to a position in seconds."),
      E("KeyframeReached", "(keyframeName: string)", "Fires when playback reaches a named keyframe."),
    ],
  },
  {
    className: "Sound",
    members: [
      P("SoundId", "string - ContentId of the audio asset."),
      P("Volume", "number - playback volume (1 = default)."),
      P("PlaybackSpeed", "number - pitch/speed multiplier (1 = normal)."),
      P("IsPlaying", "boolean - whether the sound is playing (read-only)."),
      P("IsPaused", "boolean - whether playback is paused (read-only)."),
      P("Playing", "boolean - setting false pauses; reading mirrors IsPlaying."),
      P("Looped", "boolean - whether playback loops."),
      P("TimePosition", "number - current playback position in seconds."),
      P("TimeLength", "number - total length in seconds (read-only)."),
      P("PlaybackLoudness", "number - current output loudness (read-only)."),
      P("RollOffMinDistance", "number - distance where attenuation begins."),
      P("RollOffMaxDistance", "number - distance where the sound becomes inaudible."),
      P("RollOffMode", "Enum.RollOffMode - attenuation curve type."),
      P("SoundGroup", "SoundGroup? - group whose effects/volume apply to this sound."),
      P("PlayOnRemove", "boolean - whether the sound starts when parented into the DataModel."),
      M("Play", "Play(): ()", "Starts or resumes playback."),
      M("Pause", "Pause(): ()", "Pauses playback at the current position."),
      M("Stop", "Stop(): ()", "Stops playback and resets TimePosition to 0."),
      E("Ended", "()", "Fires when playback finishes (not when looped)."),
      E("Loaded", "()", "Fires when the audio asset has loaded."),
    ],
  },
  {
    className: "ParticleEmitter",
    members: [
      P("Enabled", "boolean - whether particles are emitted."),
      P("Rate", "number - particles emitted per second."),
      P("Lifetime", "NumberRange - min/max particle lifetime in seconds."),
      P("Speed", "NumberRange - min/max initial speed in studs/s."),
      P("SpreadAngle", "Vector2 - emission cone angles in degrees."),
      P("EmissionDirection", "Enum.NormalId - face the particles emit along."),
      P("Acceleration", "Vector3 - constant acceleration applied to particles."),
      P("Drag", "number - velocity damping factor."),
      P("Color", "ColorSequence - particle colour over lifetime."),
      P("Size", "NumberSequence - particle size over lifetime."),
      P("Transparency", "NumberSequence - particle transparency over lifetime."),
      P("LightEmission", "number - how much particles emit light (0-1)."),
      P("LightInfluence", "number - how much scene lighting affects particles."),
      P("LockToPart", "boolean - whether particles stay fixed to the part's frame."),
      P("Texture", "string - ContentId of the particle sprite."),
      P("TimeScale", "number - timescale multiplier for the emitter."),
      M("Emit", "Emit(count: number): ()", "Emits count particles immediately."),
    ],
  },
  {
    className: "Attachment",
    members: [
      P("Position", "Vector3 - local position within the parent part."),
      P("Orientation", "Vector3 - local euler rotation in degrees."),
      P("CFrame", "CFrame - local position and orientation combined."),
      P("WorldPosition", "Vector3 - world-space position (read-only)."),
      P("WorldCFrame", "CFrame - world-space transform (read-only)."),
      P("Visible", "boolean - whether attachment gizmos are shown in Studio."),
      P("Axis", "Vector3 - the attachment's primary axis in world space (read-only)."),
      P("SecondaryAxis", "Vector3 - the attachment's secondary axis in world space (read-only)."),
    ],
  },
  {
    className: "ClickDetector",
    members: [
      P("CursorIcon", "string - ContentId of the cursor shown on hover."),
      P("MaxActivationDistance", "number - maximum distance in studs a click registers from."),
      E("MouseClick", "(player: Player)", "Fires when a player clicks the part."),
      E("MouseHoverEnter", "(player: Player)", "Fires when a player's mouse enters range."),
      E("MouseHoverLeave", "(player: Player)", "Fires when a player's mouse leaves range."),
      E("RightMouseClick", "(player: Player)", "Fires when a player right-clicks the part."),
    ],
  },
  {
    className: "ProximityPrompt",
    members: [
      P("ActionText", "string - main prompt action text (e.g. 'Open')."),
      P("ObjectText", "string - secondary prompt object text (e.g. a door's name)."),
      P("HoldDuration", "number - seconds the input must be held (0 = instant)."),
      P("MaxActivationDistance", "number - maximum distance in studs for activation."),
      P("RequiresLineOfSight", "boolean - whether the part must be visible to activate."),
      P("KeyboardKeyCode", "Enum.KeyCode - keyboard key that activates the prompt."),
      P("GamepadKeyCode", "Enum.KeyCode - gamepad button that activates the prompt."),
      P("Enabled", "boolean - whether the prompt can be triggered."),
      P("Style", "Enum.ProximityPromptStyle - prompt UI style."),
      P("Exclusivity", "Enum.ProximityPromptExclusivity - whether other prompts hide while this shows."),
      E("Triggered", undefined, "Fires when activated; handler receives the input type used."),
      E("PromptShown", undefined, "Fires when the prompt becomes visible to a player."),
      E("PromptHidden", undefined, "Fires when the prompt stops being visible to a player."),
      E("PromptButtonHoldBegan", undefined, "Fires when the player starts holding the activation input."),
      E("PromptButtonHoldEnded", undefined, "Fires when the player stops holding the activation input."),
    ],
  },
  {
    className: "CFrame",
    members: [
      P("Position", "Vector3 - the CFrame's position."),
      P("Rotation", "CFrame - the CFrame with its position zeroed."),
      P("LookVector", "Vector3 - direction the CFrame faces (-Z axis, read-only)."),
      P("RightVector", "Vector3 - +X axis direction (read-only)."),
      P("UpVector", "Vector3 - +Y axis direction (read-only)."),
      M("new", undefined, "Constructor: CFrame.new(position) or CFrame.new(x, y, z, r00, r01, r02, r10, ... r22)."),
      M("Lerp", "Lerp(other: CFrame, alpha: number): CFrame", "Interpolates toward another CFrame by alpha in [0, 1]."),
      M("Inverse", "Inverse(): CFrame", "The inverse transform."),
      M("PointToWorldSpace", "PointToWorldSpace(point: Vector3): Vector3", "Transforms a point from local to world space."),
      M("PointToObjectSpace", "PointToObjectSpace(point: Vector3): Vector3", "Transforms a point from world to local space."),
      M("VectorToWorldSpace", "VectorToWorldSpace(vector: Vector3): Vector3", "Rotates a vector by this CFrame (no translation)."),
      M("VectorToObjectSpace", "VectorToObjectSpace(vector: Vector3): Vector3", "Rotates a vector by the inverse of this CFrame."),
      M("ToEulerAnglesXYZ", "ToEulerAnglesXYZ(): (number, number, number)", "Orientation as XYZ euler angles in radians."),
    ],
  },
  {
    className: "Vector3",
    members: [
      P("X", "number - x component."),
      P("Y", "number - y component."),
      P("Z", "number - z component."),
      P("Magnitude", "number - length of the vector (read-only)."),
      P("Unit", "Vector3 - unit-length copy of the vector (read-only)."),
      M("new", undefined, "Constructor: Vector3.new(x, y, z)."),
      M("Dot", "Dot(other: Vector3): number", "Dot product with another vector."),
      M("Cross", "Cross(other: Vector3): Vector3", "Cross product with another vector."),
      M("Lerp", "Lerp(other: Vector3, alpha: number): Vector3", "Linear interpolation toward another vector."),
      M("Angle", "Angle(other: Vector3): number", "Angle between this vector and another, in radians."),
    ],
  },
  {
    className: "UDim2",
    members: [
      P("X", "UDim - horizontal scale/offset pair."),
      P("Y", "UDim - vertical scale/offset pair."),
      M("new", undefined, "Constructor: UDim2.new(xScale, xOffset, yScale, yOffset)."),
      M("fromOffset", "fromOffset(x: number, y: number): UDim2", "UDim2 with zero scale and pixel offsets."),
      M("fromScale", "fromScale(x: number, y: number): UDim2", "UDim2 with scale values and zero offsets."),
      M("Lerp", "Lerp(other: UDim2, alpha: number): UDim2", "Interpolates scale and offset toward another UDim2."),
    ],
  },
  {
    className: "Color3",
    members: [
      P("R", "number - red channel in [0, 1]."),
      P("G", "number - green channel in [0, 1]."),
      P("B", "number - blue channel in [0, 1]."),
      M("new", undefined, "Constructor: Color3.new(r, g, b) with channels in [0, 1]."),
      M("fromRGB", "fromRGB(r: number, g: number, b: number): Color3", "Colour from 0-255 channel values."),
      M("fromHSV", "fromHSV(h: number, s: number, v: number): Color3", "Colour from hue/saturation/value, each in [0, 1]."),
      M("Lerp", "Lerp(other: Color3, alpha: number): Color3", "Interpolates toward another colour."),
      M("ToHSV", "ToHSV(): (number, number, number)", "HSV components, each in [0, 1]."),
    ],
  },
  {
    className: "Enum",
    members: [
      P("KeyCode", "Enum category: Enum.KeyCode.<Key> keyboard/gamepad inputs."),
      P("Material", "Enum category: Enum.Material.<Name> surface materials."),
      P("EasingStyle", "Enum category: Enum.EasingStyle.<Name> tween easing styles."),
      P("EasingDirection", "Enum category: Enum.EasingDirection.<In|Out|InOut>."),
      P("PlaybackState", "Enum category: Enum.PlaybackState.<Begin|Playing|Paused|Cancelled|Completed>."),
      P("HumanoidStateType", "Enum category: Enum.HumanoidStateType.<Name> humanoid states."),
      P("UserInputType", "Enum category: Enum.UserInputType.<Name> input device types."),
      P("Font", "Enum category: Enum.Font.<Name> built-in fonts."),
      P("NormalId", "Enum category: Enum.NormalId.<Top|Bottom|Left|Right|Front|Back>."),
      P("PartType", "Enum category: Enum.PartType.<Ball|Block|Cylinder>."),
      P("PathStatus", "Enum category: Enum.PathStatus.<NoPath|Success|RequestFailed|InvalidGeometry> (Path.Status)."),
      P("RollOffMode", "Enum category: Enum.RollOffMode.<Inverse|Linear|Custom> sound attenuation."),
    ],
  },
];

const BY_CLASS = new Map<string, ApiClassEntry>(
  API_CATALOG.map((e) => [e.className.toLowerCase(), e] as const),
);

/** Case-insensitive exact class lookup; undefined for unknown classes. */
export function lookupClass(name: string): ApiClassEntry | undefined {
  if (typeof name !== "string") return undefined;
  return BY_CLASS.get(name.trim().toLowerCase());
}

/** Case-insensitive member lookup within a class; undefined if either is unknown. */
export function lookupMember(className: string, member: string): ApiMember | undefined {
  const entry = lookupClass(className);
  if (!entry || typeof member !== "string") return undefined;
  const wanted = member.trim().toLowerCase();
  return entry.members.find((m) => m.member.toLowerCase() === wanted);
}

/**
 * Substring search over class name, member name, and summary
 * (case-insensitive). Ranked: exact member match first, then
 * member-prefix, exact class, member substring, class substring,
 * then summary substring. Catalog order breaks ties.
 */
export function searchApi(query: string, limit = 20): ApiSearchResult[] {
  if (typeof query !== "string") return [];
  const q = query.trim().toLowerCase();
  if (!q || limit <= 0) return [];
  const scored: { score: number; index: number; result: ApiSearchResult }[] = [];
  let index = 0;
  for (const entry of API_CATALOG) {
    const cls = entry.className.toLowerCase();
    for (const m of entry.members) {
      const name = m.member.toLowerCase();
      const summary = (m.summary ?? "").toLowerCase();
      let score = -1;
      if (name === q) score = 0;
      else if (name.startsWith(q)) score = 1;
      else if (cls === q) score = 2;
      else if (name.includes(q)) score = 3;
      else if (cls.includes(q)) score = 4;
      else if (summary.includes(q)) score = 5;
      if (score >= 0) {
        const result: ApiSearchResult = {
          className: entry.className,
          member: m.member,
          kind: m.kind,
        };
        if (m.signature !== undefined) result.signature = m.signature;
        if (m.summary !== undefined) result.summary = m.summary;
        scored.push({ score, index, result });
      }
      index++;
    }
  }
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.result);
}

/** All catalogued class names, sorted. */
export function listClasses(): string[] {
  return API_CATALOG.map((e) => e.className).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------------------
// wish-17: api_lookup suggestions + list mode (additive; no new MCP tools).
// ---------------------------------------------------------------------------

/** Levenshtein distance (case-insensitive) with early-out above maxDist. */
function apiLev(aRaw: string, bRaw: string, maxDist: number): number {
  const a = aRaw.toLowerCase();
  const b = bRaw.toLowerCase();
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = cur;
  }
  return prev[b.length] as number;
}

export interface ApiClassSummary {
  className: string;
  memberCount: number;
  /** Member names (kind-suffixed in a parallel list when requested). */
  members?: string[];
}

/**
 * List mode for api_lookup: every catalog class (sorted) with its member count
 * and, when `includeMembers` is true, its member names. Deterministic.
 */
export function listApiClasses(includeMembers = false): ApiClassSummary[] {
  return [...API_CATALOG]
    .sort((a, b) => (a.className < b.className ? -1 : a.className > b.className ? 1 : 0))
    .map((e) => {
      const row: ApiClassSummary = { className: e.className, memberCount: e.members.length };
      if (includeMembers) row.members = e.members.map((m) => m.member);
      return row;
    });
}

/**
 * Fuzzy suggestions for a lookup miss: substring hits first (searchApi), then
 * Levenshtein-near member/class names (<= 2 edits), deduped, ranked by distance
 * then catalog order. Returns [] for empty/non-string queries.
 */
export function suggestApi(query: string, limit = 5): ApiSearchResult[] {
  if (typeof query !== "string") return [];
  const q = query.trim().toLowerCase();
  const cap = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5;
  if (!q) return [];
  const out: ApiSearchResult[] = [];
  const seen = new Set<string>();
  const push = (r: ApiSearchResult): boolean => {
    const key = `${r.className}.${r.member}`;
    if (seen.has(key)) return false;
    seen.add(key);
    out.push(r);
    return out.length >= cap;
  };
  for (const r of searchApi(q, cap)) {
    if (push(r)) return out;
  }
  const fuzzy: Array<{ dist: number; index: number; result: ApiSearchResult }> = [];
  let index = 0;
  for (const entry of API_CATALOG) {
    const clsDist = apiLev(q, entry.className, 2);
    for (const m of entry.members) {
      index++;
      const d = Math.min(apiLev(q, m.member, 2), clsDist + 1);
      if (d > 2) continue;
      const result: ApiSearchResult = { className: entry.className, member: m.member, kind: m.kind };
      if (m.signature !== undefined) result.signature = m.signature;
      if (m.summary !== undefined) result.summary = m.summary;
      fuzzy.push({ dist: d, index, result });
    }
  }
  fuzzy.sort((a, b) => a.dist - b.dist || a.index - b.index);
  for (const f of fuzzy) {
    if (push(f.result)) return out;
  }
  return out;
}
