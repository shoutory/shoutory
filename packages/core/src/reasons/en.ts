import type { EnglishTexts } from "./catalog.js";

export const TEXTS: EnglishTexts = {
  channel_token_expiring: {
    message: "A channel's connection ends within 7 days and cannot renew itself.",
    next_step: "Reconnect the channel before it ends.",
  },
  channel_needs_reconnect: {
    message: "A channel lost its connection and posts to it are on hold.",
    next_step: "Reconnect the channel.",
  },
  queue_day_empty: {
    message: "A day in the next 7 has queue slots but no scheduled post.",
    next_step: "Schedule a post for that day or add it to the queue.",
  },
  approval_waiting_overdue: {
    message: "A post has waited for approval for more than 24 hours.",
    next_step: "Ask an approver to decide it.",
  },
  approval_nobody_can_decide: {
    message: "Nobody can approve a post that is waiting, so it will not go out.",
    next_step: "Check the approval policy, then send it again.",
  },
  post_needs_a_person: {
    message: "A post failed or needs a person to decide what happens next.",
    next_step: "Open the post and choose what to do.",
  },
  validation_failed: {
    message: "Some of what was sent is not in the expected form.",
    next_step: "Check what you entered and correct it.",
    agent_next_step: "Correct the arguments to match the tool's input schema.",
  },
  credential_in_url: {
    message: "Sign-in details cannot be sent in the address.",
    next_step: "Send them in the request header.",
  },
  payload_too_large: { message: "What was sent is too large.", next_step: "Send less at once." },
  unsupported_media_type: {
    message: "The content was sent in a format that is not accepted.",
    next_step: "Send it as JSON.",
  },
  not_found: {
    message: "This was not found.",
    next_step: "It may have been deleted. Check the address, or ask a person who has access.",
    agent_next_step: "Use list_posts, search or list_channels to get an id that exists.",
  },
  csrf_rejected: {
    message: "The request did not come from this page.",
    next_step: "Open Shoutory again, then try once more.",
  },
  unauthenticated: {
    message: "You are not signed in.",
    next_step: "Sign in, then try again.",
    agent_next_step: "Ask the person to connect this app to Shoutory again.",
  },
  api_key_revoked: {
    message: "The API key has been revoked.",
    next_step: "Create a new key.",
    agent_next_step: "Ask the person to connect this app again, or to give it a new key.",
  },
  api_key_expired: {
    message: "The API key has expired.",
    next_step: "Create a new key.",
    agent_next_step: "Ask the person to connect this app again, or to give it a new key.",
  },
  api_key_inactive: {
    message: "This API key cannot be used now: the person it belongs to has no access.",
    next_step: "Ask an admin to restore that person's access, or create a new key.",
    agent_next_step: "Ask the person to have their access restored, or to give this app a new key.",
  },
  invalid_credentials: {
    message: "The email or password is not correct.",
    next_step: "Check both, or reset your password.",
  },
  email_not_verified: {
    message: "Your email address is not confirmed yet.",
    next_step: "Open the link we sent to your email.",
  },
  forbidden: {
    message: "You are not allowed to do this.",
    next_step: "Ask a workspace Owner or Admin for access.",
    agent_next_step: "Ask a person to do this in Shoutory.",
  },
  conflict: {
    message: "This cannot be done in its current state.",
    next_step: "Look at it again to see how it is now.",
    agent_next_step: "Read it again with get_post_status or list_posts, then decide.",
  },
  precondition_failed: {
    message: "This changed since you read it.",
    next_step: "Load it again, then make your change.",
    agent_next_step: "Read it again with get_post_status, then send the new version.",
  },
  precondition_required: {
    message: "The request does not say which version it is based on.",
    next_step: "Read the item first and send its version.",
  },
  unprocessable_content: {
    message: "This cannot be saved as it is.",
    next_step: "Change what you added last.",
    agent_next_step: "Check the post with validate_post and fix what it lists.",
  },
  limit_reached: {
    message: "A limit has been reached.",
    next_step: "Remove one you no longer use, or try again later.",
  },
  invitation_unusable: {
    message: "This invitation can no longer be used.",
    next_step: "Ask the person who invited you for a new invitation.",
  },
  link_unusable: { message: "This link can no longer be used.", next_step: "Ask for a new link." },
  route_sunset: {
    message: "This part of the API has been removed.",
    next_step: "Use the newer one named in the API documentation.",
  },
  step_up_required: {
    message: "Confirm your identity again to continue.",
    next_step: "Enter your password or sign-in code.",
    agent_next_step: "Ask the person to do this in Shoutory.",
  },
  password_reset_required: {
    message: "Your password has to be changed before you sign in.",
    next_step: "Use the reset password link on the sign-in page.",
  },
  sso_required: {
    message: "Sign in with your company account.",
    next_step: "Choose company sign-in on the sign-in page.",
  },
  too_many_requests: {
    message: "Too many attempts in a short time.",
    next_step: "Wait a few minutes, then try again.",
    agent_next_step: "Wait the time the answer gives, then call again.",
  },
  service_unavailable: {
    message: "Shoutory is not available right now.",
    next_step: "Try again in a few minutes.",
  },
  internal_error: {
    message: "We could not finish this, and we do not know why yet.",
    next_step: "Check whether it was done, then contact the person who runs Shoutory with the request id.",
    agent_next_step: "Check the result with get_post_status before calling again.",
  },
  workspace_required: {
    message: "No workspace was named.",
    next_step: "Choose the workspace.",
    agent_next_step:
      "Call get_workspace_context without workspace_id to see the workspaces you were granted.",
  },
  confirmation_not_supported: {
    message: "This app cannot ask you to confirm the action.",
    next_step: "Do it in Shoutory.",
    agent_next_step: "Ask the person to do it in Shoutory.",
  },
  unknown_label: {
    message: "A label name does not exist.",
    next_step: "Choose a label that exists, or create it first.",
    agent_next_step: "Call get_workspace_context for the label names.",
  },
  unknown_campaign: {
    message: "This campaign does not exist.",
    next_step: "Choose a campaign that exists, or create it first.",
    agent_next_step: "Call get_workspace_context for the campaign names.",
  },
  no_queue_slots: {
    message: "No queue can give these channels a time.",
    next_step: "Pick a date and time, or add slots to a queue for these channels.",
    agent_next_step: "Call schedule_post with a time in at, or ask a person to set up the queue.",
  },
  agent_policy_required: {
    message: "This connection has no agent rules in the workspace.",
    next_step: "Ask a workspace Owner or Admin to set them under Agents.",
  },
  agent_kind_not_allowed: {
    message: "The agent rules of this connection do not allow this kind of action.",
    next_step: "Ask a workspace Owner or Admin to change them, or do it yourself.",
    agent_next_step: "Ask a person to do this in Shoutory.",
  },
  unknown_channel: {
    message: "A channel named here is not in this workspace.",
    next_step: "Choose channels from this workspace.",
    agent_next_step: "Call list_channels for the channel ids.",
  },
  too_large: {
    message: "The file or answer is larger than allowed.",
    next_step: "Choose a smaller one.",
    agent_next_step: "Ask for fewer items in one call.",
  },
  still_running: {
    message: "The work is taking longer than the answer can wait.",
    next_step: "Check the result before you start it again.",
    agent_next_step: "Call get_post_status or list_posts before calling again.",
  },
  provider_cooldown: {
    message: "The network's limit was reached or it asked to wait, so the post is paused.",
    next_step: "Wait; it continues by itself.",
  },
  api_sunset: {
    message: "The network retired the way Shoutory posts there, so the post is paused.",
    next_step: "Ask the person who runs Shoutory to update it.",
  },
  channel_disabled: {
    message: "The channel is turned off, so the post is held.",
    next_step: "Turn the channel on.",
  },
  pending: {
    message: "The channel was disconnected before this post was sent.",
    next_step: "Reconnect the channel.",
  },
  provider_accepted: {
    message: "The network accepted this post, but we lost the connection before it confirmed it.",
    next_step: "Reconnect the channel so we can check.",
  },
  unknown_external_state: {
    message: "We could not confirm whether this was posted, and the channel is disconnected.",
    next_step: "Reconnect the channel so we can check.",
  },
  past_due_after_reconnect: {
    message: "The channel was disconnected when this was due, so nothing was posted.",
    next_step: "Open the post and publish it now, move it or drop it.",
    agent_next_step: "Ask a person to decide on the post.",
  },
  awaiting_user_timeout: {
    message: "The post waited for someone to finish it on the network, and the time ran out.",
    next_step: "Open the post and check the channel.",
    agent_next_step: "Ask a person to check the channel.",
  },
  media_unreachable: {
    message: "The network could not fetch a file of this post.",
    next_step: "Open the post and check the channel before you send it again.",
    agent_next_step: "Ask a person to check the channel.",
  },
  no_remote_id: {
    message: "The network did not say which post it created, so we cannot confirm it.",
    next_step: "Check the channel, then say on the post what you found.",
    agent_next_step: "Ask a person to check the channel.",
  },
  credential_unavailable: {
    message: "The saved access to this channel could not be read.",
    next_step: "Reconnect the channel.",
  },
  restored: {
    message: "This post is held after a restore.",
    next_step: "Open it and say whether it was posted.",
    agent_next_step: "Ask a person to answer on the restore page.",
  },
  workspace_deleted: {
    message: "This was cancelled because the workspace is being deleted.",
    next_step: "Ask an Owner to restore the workspace if this was not intended.",
  },
  already_published: {
    message: "This is already published.",
    next_step: "Open the post to see it.",
    agent_next_step: "Call get_post_status to see what is live.",
  },
  media_rejected: {
    message: "The network did not accept a file of this post, so sending stopped.",
    next_step: "Open the post to see what was posted, then change the file.",
  },
  worker_stopped: {
    message: "Publishing stopped three times while this post was being prepared, so nothing was posted.",
    next_step: "Duplicate it, and change its files if it has any.",
  },
  send_refused: {
    message: "This channel could not take the post, so nothing was posted there.",
    next_step: "Open the post and change it for this channel.",
    agent_next_step: "Check it with validate_post, then fix what it lists.",
  },
  media_copy_failed: {
    message: "A file could not be prepared before the time passed, so nothing was posted.",
    next_step: "Pick a new time or publish now.",
  },
  provider_not_accepting: {
    message: "The network did not accept the post before its time passed, so nothing was posted.",
    next_step: "Pick a new time or publish now.",
  },
  held_restore: {
    message: "This post is held after a restore.",
    next_step: "Open it and say whether it was posted.",
  },
  held_client: { message: "A client put this post on hold.", next_step: "Release it or schedule it again." },
  held_media: {
    message: "A file of this post is still being prepared or was not accepted, so the post waits.",
    next_step: "Open the post and check its files.",
  },
  held_queue_paused: {
    message: "The queue is paused, so this post is held.",
    next_step: "Resume the queue.",
  },
  over_budget: {
    message: "This is over the agent's daily limit, so it waits for a person.",
    next_step: "Review it and decide.",
    agent_next_step: "Wait for a person to decide; check it with get_post_status.",
  },
  account_suspended: {
    message: "This account is suspended.",
    next_step: "Contact the person who runs Shoutory.",
  },
  address_not_allowed: { message: "This address is not allowed.", next_step: "Use a public https address." },
  admin: {
    message: "A password link cannot be made for an admin of this installation.",
    next_step: "The person who runs the server can let them in again with its admin command.",
  },
  already_being_sent: {
    message: "This post is being sent right now.",
    next_step: "Wait until sending ends, then check it.",
    agent_next_step: "Call get_post_status until it is no longer publishing.",
  },
  already_decided: {
    message: "This request is already decided.",
    next_step: "Look at the request again to see the decision.",
    agent_next_step: "Call get_post_status to see the decision.",
  },
  invitation_already_ended: {
    message: "This invitation has already ended.",
    next_step: "Send a new invitation if it is still needed.",
  },
  channel_already_ended: {
    message: "This channel is already disconnected or turned off.",
    next_step: "Look at the channel again to see how it is now.",
    agent_next_step: "Call list_channels to see its state.",
  },
  already_in_pool: {
    message: "This post is already in a pool.",
    next_step: "Remove it from that pool first.",
  },
  already_member: {
    message: "You are already a member.",
    next_step: "Open your workspaces from the start page.",
  },
  already_owner: {
    message: "This person is already the Owner.",
    next_step: "Look at the members again to see the current roles.",
  },
  already_waiting: {
    message: "This delivery is already waiting to be sent.",
    next_step: "Wait for it, then check the delivery log.",
    agent_next_step: "Call list_webhooks later to see the delivery.",
  },
  anchor_moved: {
    message: "The text changed, so this suggestion cannot be applied.",
    next_step: "Make the change by hand, or ask for a new suggestion.",
  },
  approval_reset_needs_confirm: {
    message: "This change means the post needs approval again.",
    next_step: "Confirm the change to send it for approval again.",
    agent_next_step: "Ask a person to make this change in Shoutory, where they can confirm it.",
  },
  approval_whole_post: {
    message: "Approval covers the whole post, so one channel cannot be scheduled or moved alone.",
    next_step: "Schedule the whole post, or move it from the Posts page.",
    agent_next_step: "Call schedule_post for the whole post.",
  },
  approver_cap: {
    message: "A step names more approvers than it can hold.",
    next_step: "Name fewer approvers in that step.",
  },
  below_floor: {
    message: "The audit log cannot be kept for less time than the organization requires.",
    next_step: "Choose a longer time.",
  },
  break_glass_limit: {
    message: "The most emergency Owners are already named.",
    next_step: "Remove one before you name another.",
  },
  budget_needs_admin: {
    message: "This request is over an agent's daily limit and cannot be decided this way.",
    next_step: "An Owner or Admin decides it on the Approvals page.",
  },
  busy: {
    message: "Something else is changing this right now.",
    next_step: "Wait a moment, then try again.",
  },
  campaign_archived: { message: "This campaign is archived.", next_step: "Choose another campaign." },
  campaign_cap: {
    message: "The workspace has the most campaigns it can hold.",
    next_step: "Use one of the campaigns you already have.",
  },
  campaign_exists: { message: "A campaign with this name already exists.", next_step: "Use another name." },
  capability_missing: {
    message: "A channel of this post can no longer do this.",
    next_step: "Remove that channel, or change the post.",
    agent_next_step: "Check the post with validate_post.",
  },
  channel_busy: {
    message: "A post is being sent to this channel right now.",
    next_step: "Wait until it is sent, then disconnect.",
  },
  channel_not_connected: {
    message: "A channel is not connected.",
    next_step: "Reconnect it. If it is in a post, you can take it out of the post instead.",
    agent_next_step: "Call list_channels to see which channel needs a person to reconnect it.",
  },
  channel_not_in_queue: {
    message: "The queue does not post to every channel of this post.",
    next_step: "Add the missing channel to the queue, or choose another queue.",
  },
  channel_still_scheduled: {
    message: "A channel you removed is still waiting to be sent.",
    next_step: "Unschedule this channel first, then remove it.",
    agent_next_step: "Unschedule the post with unschedule_post, remove the channel, then schedule it again.",
  },
  comment_cap: {
    message: "This version has the most comments it can hold.",
    next_step: "Older comments must be deleted first, or comment on a newer version.",
  },
  contact_cap: {
    message: "The workspace has the most contacts it can hold.",
    next_step: "Use a contact that is already in the list.",
  },
  contact_disabled: {
    message: "This contact is disabled.",
    next_step: "Enable the contact, or choose another one.",
  },
  contact_exists: {
    message: "That contact already exists.",
    next_step: "Send a link to the existing contact instead.",
  },
  content_bound: {
    message: "Part of this post is longer or larger than can be saved.",
    next_step: "Shorten what you added last.",
    agent_next_step: "Shorten the text, then check it with validate_post.",
  },
  snapshot_too_large: {
    message: "This post holds more than can be saved.",
    next_step: "Shorten the text, or remove some of what you added.",
    agent_next_step: "Shorten the text, then check it with validate_post.",
  },
  invalid_scope: {
    message: "There is nothing left to allow.",
    next_step: "Tick the box for approvals, or deny the request.",
  },
  contrast: {
    message: "These colours are too faint to read.",
    next_step: "Choose colours with more contrast.",
  },
  current_password_wrong: {
    message: "The current password is not correct.",
    next_step: "Enter your current password again.",
  },
  decide_needs_approver: {
    message: "Only someone who can approve posts may let an app decide approvals.",
    next_step: "Turn that permission off, or ask an approver.",
  },
  delete_needs_admin: {
    message: "Only an Admin of a workspace may let an app delete there.",
    next_step: "Turn deleting off, or leave those workspaces out.",
  },
  delete_window_closed: {
    message: "The network no longer allows this post to be deleted.",
    next_step: "Delete it on the network itself.",
  },
  deletion_requested: { message: "The workspace is set to be deleted.", next_step: "Restore it first." },
  different_bytes: {
    message: "The uploaded file is not the one that was announced.",
    next_step: "Upload the file again from the start.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  digest: {
    message: "The file arrived damaged.",
    next_step: "Upload it again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  draft_invalid: {
    message: "This draft can no longer be read as it is.",
    next_step: "Open it in the composer and save it again.",
    agent_next_step: "Update it with update_post.",
  },
  duplicate_address: { message: "This feed is already added.", next_step: "Pick another feed." },
  duplicate_file: {
    message: "This file was already imported.",
    next_step: "Open the earlier import, or choose another file.",
  },
  duplicate_variant: { message: "The same channel is on this post twice.", next_step: "Remove one of them." },
  edit_window_closed: {
    message: "The network no longer allows this post to be edited.",
    next_step: "Edit it on the network itself, or make a new post.",
  },
  email_mismatch: {
    message: "This invitation is for another email address.",
    next_step: "Sign in with the address that was invited.",
  },
  email_taken: { message: "An account with this email already exists.", next_step: "Sign in with it." },
  email_unverified: {
    message: "Your email address is not confirmed yet.",
    next_step: "Confirm it with the link we sent you.",
  },
  empty: { message: "The uploaded file is empty.", next_step: "Choose another file." },
  endpoint_cap: {
    message: "The workspace has the most webhooks it can hold.",
    next_step: "Delete one you no longer use.",
    agent_next_step: "Call list_webhooks and ask the person which to remove.",
  },
  exists: { message: "This domain is already added.", next_step: "Choose another domain." },
  expired: {
    message: "This invitation has expired.",
    next_step: "Ask the person who invited you for a new invitation.",
  },
  export_expired: {
    message: "This export expired and its files were removed.",
    next_step: "Request a new one.",
  },
  upload_expired: {
    message: "The time to finish this upload has passed.",
    next_step: "Start the upload again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  feed_cap: {
    message: "The workspace has the most feeds it can hold.",
    next_step: "Delete a feed you no longer use.",
  },
  fetch_failed: {
    message: "The linked address could not be reached.",
    next_step: "Check the link, or upload the file instead.",
  },
  grant_consumed: {
    message: "This approval was already used to send the post.",
    next_step: "Open the post to see what happened.",
    agent_next_step: "Call get_post_status.",
  },
  grant_required: {
    message: "This post has no approval that allows sending it.",
    next_step: "Send it for approval.",
  },
  grant_stale: {
    message: "The post changed after it was approved.",
    next_step: "Send it for approval again.",
  },
  handed_links_off: {
    message: "This workspace does not allow links you hand to clients yourself.",
    next_step: "Send the link by email, or ask the Owner to allow it.",
  },
  has_operations: {
    message: "This post has a publishing record, so it cannot be discarded.",
    next_step: "Archive it instead.",
  },
  has_pool: { message: "This queue has an evergreen pool.", next_step: "Remove the pool first." },
  hashtag_group_cap: {
    message: "The workspace has the most hashtag groups it can hold.",
    next_step: "Delete one you no longer use.",
  },
  hashtag_group_exists: {
    message: "A hashtag group with this name already exists.",
    next_step: "Use another name.",
  },
  heic_unsupported: {
    message: "HEIC photos are not supported.",
    next_step: "Save the photo as JPEG and upload that.",
  },
  held_by_client: {
    message: "A client put this post on hold.",
    next_step: "Release it or schedule it again first.",
    agent_next_step: "Ask a person to release it.",
  },
  held_by_restore: {
    message: "This post is held after a restore.",
    next_step: "Open it and say whether it was posted.",
    agent_next_step: "Ask a person to answer on the restore page.",
  },
  held_has_changes: {
    message: "This held post has changes that are not scheduled.",
    next_step: "Schedule it again instead of releasing it.",
  },
  host_invalid: {
    message: "That is not a server address.",
    next_step: "Type only the address, like social.example.",
  },
  host_not_allowed: {
    message: "That address does not belong to this network.",
    next_step: "Copy it again from the network.",
  },
  idea_cap: {
    message: "The workspace has the most ideas it can hold.",
    next_step: "Delete an idea you no longer need.",
  },
  idempotency_key_consumed: {
    message: "This request was already done and its answer cannot be shown again.",
    next_step: "Check the list before you create another.",
  },
  idempotency_key_in_flight: {
    message: "The same request is still being handled.",
    next_step: "Wait a moment, then send it again with the same key.",
  },
  idempotency_key_invalid: {
    message: "The idempotency key has a character that is not allowed.",
    next_step: "Use letters, digits and marks, with no space.",
  },
  idempotency_key_too_long: {
    message: "The idempotency key is too long.",
    next_step: "Use a key of at most 255 characters.",
  },
  idempotency_key_required: {
    message: "The request has no idempotency key.",
    next_step: "Send one in the Idempotency-Key header.",
  },
  idempotency_key_reserved: {
    message: "This idempotency key is kept for Shoutory's own use.",
    next_step: "Choose another key.",
  },
  idempotency_key_reused: {
    message: "This idempotency key was already used for a different request.",
    next_step: "Use a new key for a new request.",
    agent_next_step: "Use a new idempotency key for new content.",
  },
  in_flight: {
    message: "The same request is still being handled.",
    next_step: "Wait a moment, then check the result.",
  },
  in_progress: { message: "An export is already being made.", next_step: "Wait for it to finish." },
  in_the_past: { message: "This time has already passed.", next_step: "Choose a later time." },
  role_in_use: {
    message: "This role is still used by a member, an invitation or the approval rules.",
    next_step: "Move them to another role first.",
  },
  media_in_use: {
    message: "A post, a pending send or the workspace picture still uses this file.",
    next_step: "Remove the file from there first.",
  },
  instance_rate_limited: {
    message: "That server asked us to wait.",
    next_step: "Try again in a few minutes.",
  },
  instance_unreachable: {
    message: "We could not reach that server.",
    next_step: "Check the address, or try again later.",
  },
  is_copy: { message: "A pool made this post.", next_step: "Add the post it was made from instead." },
  issuer_locked: {
    message: "The issuer address cannot change after people have signed in with it.",
    next_step: "Keep the address that is saved.",
  },
  item_cap: { message: "This pool has the most posts it can hold.", next_step: "Remove a post first." },
  key_unusable: {
    message: "Nothing was sent because the signing secret could not be opened.",
    next_step: "Create a new signing secret.",
  },
  label_cap: {
    message: "The workspace has the most labels it can hold.",
    next_step: "Delete one you no longer use.",
  },
  label_exists: { message: "A label with this name already exists.", next_step: "Use another name." },
  last_admin: {
    message: "You are the only admin of this installation.",
    next_step: "Ask the person who runs the server to add another admin first.",
  },
  last_method: {
    message: "This is your only way to sign in.",
    next_step: "Set a password or link another sign-in first.",
  },
  last_owner: {
    message: "This is the only Owner of the workspace.",
    next_step: "Make someone else the Owner first.",
  },
  lateness_out_of_range: {
    message: "The late publish window is outside what is allowed.",
    next_step: "Choose a value within the range shown.",
  },
  local_due_not_allowed: {
    message: "A new time cannot be set with this choice.",
    next_step: "Send the choice without a time.",
  },
  local_due_required: { message: "This choice needs a new time.", next_step: "Choose a date and time." },
  lookup_failed: {
    message: "The domain records could not be read.",
    next_step: "Wait a few minutes, then check again.",
  },
  mention_lookup_failed: {
    message: "The network could not be searched for people.",
    next_step: "Try again, or type the name as plain text.",
  },
  mail_not_set_up: {
    message: "Mail is not set up, so nothing was sent.",
    next_step: "Ask the person who runs this server to set up mail.",
  },
  mail_set_up: {
    message: "This is only available when mail is not set up.",
    next_step: "Use the email way instead.",
  },
  media_not_ready: {
    message: "A file is still being prepared.",
    next_step: "Wait until it is ready.",
    agent_next_step: "Call find_media until the file is ready.",
  },
  export_not_ready: { message: "The export is not ready yet.", next_step: "Wait until it is ready." },
  media_preparing: {
    message: "A file of this post is still being prepared.",
    next_step: "Wait until it is ready.",
    agent_next_step: "Call find_media until the file is ready.",
  },
  media_too_many: {
    message: "A channel takes fewer files than this post has.",
    next_step: "Remove some files for that channel.",
    agent_next_step: "Check the post with validate_post.",
  },
  media_unavailable: {
    message: "A file here can no longer be used.",
    next_step: "Remove it or choose another file.",
    agent_next_step: "Call find_media for a file that is ready.",
  },
  media_urls_locked: {
    message: "The file links of this row can no longer be changed.",
    next_step: "Start a new import to change them.",
  },
  mode_conflict: {
    message: "This import was already started in another way.",
    next_step: "Look at the import again to see how it is going.",
  },
  name_taken: { message: "A role with this name already exists.", next_step: "Use another name." },
  no_approval_policy: {
    message: "This workspace has no approval rules.",
    next_step: "Ask an Owner or Admin to set them, or schedule the post.",
    agent_next_step: "Ask the person first. If they agree, call schedule_post without require_approval.",
  },
  no_break_glass: {
    message: "No Owner could sign in if company sign-in failed.",
    next_step: "Name an emergency Owner with a password and a second factor first.",
  },
  no_channel_left: {
    message: "None of the channels you picked can be reached.",
    next_step: "Pick a connected channel, or reconnect one.",
    agent_next_step: "Call list_channels for connected channels.",
  },
  no_checksum: {
    message: "The upload has no check value, so it cannot be confirmed.",
    next_step: "Upload the file again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  no_eligible_approver: {
    message: "No one can approve this post.",
    next_step: "Add an approver who did not write the post or send it for approval.",
    agent_next_step: "Ask a person to change the approval steps.",
  },
  no_free_slot: {
    message: "The queue has no free time.",
    next_step: "Choose a date and time, or add slots to the queue.",
    agent_next_step: "Call schedule_post with a time in at.",
  },
  no_nonce: {
    message: "This link has to be opened in the browser that asked for it.",
    next_step: "Open it in that browser, or ask for a new link.",
  },
  no_object: {
    message: "The file did not arrive.",
    next_step: "Upload it again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  no_password: {
    message: "Your account has no password yet.",
    next_step: "Ask for a reset link to set one, then try again.",
  },
  no_provider: {
    message: "Company sign-in has no provider yet.",
    next_step: "Save the provider settings first.",
  },
  no_upload: {
    message: "There is no upload in progress for this file.",
    next_step: "Start the upload again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  not_a_slot: { message: "That time is no longer a slot of this queue.", next_step: "Choose another slot." },
  not_asked: {
    message: "No approval is being asked for this post.",
    next_step: "Look at the post again to see how it is now.",
    agent_next_step: "Call get_post_status.",
  },
  not_author: {
    message: "You cannot make this change to someone else's comment.",
    next_step: "Ask the person who wrote it, or an Owner or Admin.",
  },
  not_decider: {
    message: "Only the person who approved can take that approval back.",
    next_step: "Ask that person to do it.",
  },
  not_deletable: {
    message: "This file cannot be deleted now.",
    next_step: "Look at the file again to see its state.",
  },
  not_editable_after_publish: {
    message: "This change cannot be sent to a post that is already published.",
    next_step: "Duplicate the post to publish the change.",
  },
  not_in_grace: {
    message: "This can no longer be restored, or it is not set to be deleted.",
    next_step: "Look at it again to see how it is now.",
  },
  not_in_step: { message: "This step is for other approvers.", next_step: "Wait for them to decide." },
  not_multipart: { message: "This upload is not sent in parts.", next_step: "Send the file in one piece." },
  not_open_suggestion: {
    message: "Someone already applied or resolved this suggestion.",
    next_step: "Look at the post again to see how it is now.",
  },
  not_partial: {
    message: "No part of this post is left to send.",
    next_step: "Look at the post again to see how it is now.",
    agent_next_step: "Call get_post_status.",
  },
  not_pending: {
    message: "This upload is already closed.",
    next_step: "Open the media library to see the file.",
    agent_next_step: "Call find_media to check the file.",
  },
  not_published: {
    message: "This post is not on the network, so this cannot be done.",
    next_step: "Look at the post again to see how it is now.",
  },
  not_requester: {
    message:
      "Only the person who asked for the approval, or someone allowed to settle posts such as an Owner or Admin, can take it back.",
    next_step: "Ask one of them.",
  },
  not_unlinkable: {
    message: "This sign-in cannot be unlinked.",
    next_step: "Look at your sign-in methods again to see how they are now.",
  },
  not_verified: {
    message: "The domain is not verified yet.",
    next_step: "Add the record shown, then check again.",
  },
  link_not_waiting: {
    message: "This channel is not waiting to be confirmed.",
    next_step: "Look at the channel again to see how it is now.",
  },
  hold_not_possible: {
    message: "This post can no longer be put on hold.",
    next_step: "Contact the team that sent you the link.",
  },
  restore_not_held: {
    message: "This post is no longer held after the restore.",
    next_step: "Look at the held posts again to see what is left.",
  },
  nothing_to_undo: {
    message: "There is nothing to undo.",
    next_step: "Look at the post again to see how it is now.",
  },
  oauth_app_cap: {
    message: "The most apps are already registered.",
    next_step: "Delete an app you no longer use.",
  },
  one_decider: {
    message: "You or your app already decided this request.",
    next_step: "Ask another approver to decide.",
  },
  open_job_cap: { message: "Too many imports are open at once.", next_step: "Finish or cancel one first." },
  operation_in_flight: {
    message: "Part of this post is being sent right now.",
    next_step: "Wait until it ends, then continue.",
    agent_next_step: "Call get_post_status, then resume_post_parts.",
  },
  organization_in_deletion: {
    message: "The organization is set to be deleted.",
    next_step: "Restore the organization first.",
  },
  other_account: {
    message: "You are signed in to a different account than this link belongs to.",
    next_step: "Sign in with your present address and open the link again.",
  },
  part_length: { message: "A piece of the file has the wrong size.", next_step: "Start the upload again." },
  part_missing: {
    message: "A piece of the file has not arrived.",
    next_step: "Send the missing piece, then finish the upload.",
  },
  part_number: {
    message: "A piece number is outside this upload.",
    next_step: "Use the piece numbers of this upload.",
  },
  part_unresolved: {
    message: "An earlier part may or may not have been posted.",
    next_step: "Resolve that part before you continue.",
    agent_next_step: "Ask a person to resolve that part.",
  },
  password_breached: {
    message: "That password appeared in a data breach.",
    next_step: "Choose a password you have not used before.",
  },
  pending_duplicate: {
    message: "This email already has a waiting invitation.",
    next_step: "Resend or cancel that invitation.",
  },
  pick_new_time: {
    message: "The old time of this post has passed.",
    next_step: "Choose a new time.",
    agent_next_step: "Call schedule_post with a new time.",
  },
  policy_exists: {
    message: "Someone changed the approval rules first.",
    next_step: "Look at the rules as they are now, then make your change.",
  },
  pool_cap: {
    message: "The workspace has the most pools it can hold.",
    next_step: "Delete a pool you no longer use.",
  },
  pool_exists: { message: "This queue already has a pool.", next_step: "Change the pool it has." },
  post_archived: { message: "This post is archived.", next_step: "Restore it to make changes." },
  post_in_flight: {
    message: "This post is being sent right now.",
    next_step: "Wait until sending ends, or duplicate the post.",
    agent_next_step: "Call get_post_status until it is no longer publishing.",
  },
  post_label_cap: { message: "This post has the most labels it can hold.", next_step: "Take one off first." },
  post_not_scheduled: {
    message: "This post has no coming time to change.",
    next_step: "Schedule it first.",
    agent_next_step: "Call schedule_post.",
  },
  post_published: {
    message: "This post is already published.",
    next_step: "Edit it instead.",
    agent_next_step: "Ask a person to edit the published post in Shoutory.",
  },
  post_removed: {
    message: "This post was removed, so its remaining parts cannot be sent.",
    next_step: "Copy its text into a new post.",
    agent_next_step: "Call create_draft.",
  },
  post_type_unsupported: {
    message: "A channel does not take this kind of post.",
    next_step: "Change the post for that channel, or remove the channel.",
    agent_next_step: "Check the post with validate_post.",
  },
  post_unknown_state: {
    message: "We cannot tell whether this post was published.",
    next_step: "Check the channel, then resolve it on the post.",
    agent_next_step: "Ask a person to resolve it.",
  },
  preset_cap: {
    message: "The workspace has the most presets it can hold.",
    next_step: "Delete one you no longer use.",
  },
  provider_rate_limited: {
    message: "The network asked us to wait.",
    next_step: "Try again in a few minutes.",
  },
  provider_unavailable: {
    message: "This installation of Shoutory does not offer the network of a channel.",
    next_step: "Remove the channel, or ask the person who runs Shoutory.",
  },
  provider_unreachable: { message: "We could not reach the network.", next_step: "Try again later." },
  queue_slot_shared: {
    message: "Other channels of this post still hold this queue's time.",
    next_step: "Add the whole post to the queue, or take it out of the queue first.",
  },
  raise_needs_holder: {
    message: "You cannot give an app a permission you do not have.",
    next_step: "Turn that permission off.",
  },
  rate_limited: {
    message: "Too many attempts in a short time.",
    next_step: "Wait a few minutes, then try again.",
  },
  recurrence_exists: {
    message: "This recurring post already exists.",
    next_step: "Change the one that exists.",
  },
  recurrence_template: {
    message: "A repeating schedule uses this post.",
    next_step: "Delete or change that schedule first.",
  },
  reference_removed: {
    message: "A channel or file of this post was removed meanwhile.",
    next_step: "Look at the post again and choose again.",
    agent_next_step:
      "Call find_media for a file that is still there, then update_post. Ask a person about a removed channel.",
  },
  request_already_open: {
    message: "This post already has an open approval request.",
    next_step: "Wait for the decision, or take the request back.",
    agent_next_step: "Call get_post_status.",
  },
  request_not_open: {
    message: "This request is closed.",
    next_step: "Look at the request again to see the decision.",
    agent_next_step: "Call get_post_status.",
  },
  request_replaced: {
    message: "A newer approval request replaced this one.",
    next_step: "Open the newer request.",
  },
  restore: {
    message: "Shoutory is being restored and cannot take changes yet.",
    next_step: "Try again later.",
  },
  resume_cannot_edit: {
    message: "Continuing a post takes no changes to it.",
    next_step: "Send the request without any content.",
    agent_next_step: "Call resume_post_parts without content.",
  },
  resume_cap_reached: {
    message: "This post was continued the most times allowed.",
    next_step: "Make a new post for the remaining parts.",
    agent_next_step: "Call create_draft with the remaining text.",
  },
  revoked: {
    message: "This invitation was cancelled.",
    next_step: "Ask the person who invited you for a new invitation.",
  },
  role_cap: {
    message: "The workspace has the most roles it can hold.",
    next_step: "Delete one you no longer use.",
  },
  role_lost: {
    message: "You no longer hold the role this step needs.",
    next_step: "Ask an Owner or Admin about your role.",
  },
  same_address: { message: "That is already your email address.", next_step: "Enter a different address." },
  secret_generation: {
    message: "Someone changed the provider settings first.",
    next_step: "Look at the settings as they are now, then save again.",
  },
  secret_refused: {
    message: "The network did not accept that.",
    next_step: "Check that you copied all of it.",
  },
  self: { message: "You cannot do this to your own account.", next_step: "Ask another admin." },
  self_approval_forbidden: {
    message: "You cannot approve this post yourself.",
    next_step: "Ask another approver to decide.",
  },
  set_a_schedule_or_write_the_date: {
    message: "No queue holds all the channels of this row.",
    next_step: "Write a date and time, or set up a queue for them.",
  },
  shortener_failed: {
    message: "The link shortener could not shorten a link.",
    next_step: "The post keeps the full link; check the link shortener settings.",
  },
  size_mismatch: { message: "The uploaded file is not the announced size.", next_step: "Upload it again." },
  size: { message: "The pieces do not add up to the announced size.", next_step: "Start the upload again." },
  slot_not_in_queue: {
    message: "That time is not a slot of this queue.",
    next_step: "Choose one of the queue's slots.",
  },
  slot_passed: { message: "This time has already passed.", next_step: "Choose a later slot." },
  slot_taken: { message: "Another post took that slot.", next_step: "Choose another slot." },
  snippet_cap: {
    message: "The workspace has the most saved snippets it can hold.",
    next_step: "Delete one you no longer use.",
  },
  snippet_exists: { message: "A snippet with this name already exists.", next_step: "Use another name." },
  sole_owner: {
    message: "You are the only Owner of an organization or workspace.",
    next_step: "Give it another Owner or delete it first.",
  },
  sso: {
    message: "This person signs in with a company account and has no password here.",
    next_step: "Ask them to sign in with that account.",
  },
  stale: {
    message: "This changed since you opened it.",
    next_step: "Look at it again to see how it is now.",
  },
  stale_version: {
    message: "This changed since you read it.",
    next_step: "Read it again, then decide.",
    agent_next_step: "Call get_post_status, then use the new version.",
  },
  starts_on_out_of_range: {
    message: "The start date is more than a year from today.",
    next_step: "Choose a date within a year of today.",
  },
  step_cap: { message: "The approval rules have more steps than allowed.", next_step: "Remove a step." },
  storage_full: {
    message: "The workspace has no room left for more files.",
    next_step: "Delete files you no longer need.",
  },
  suspended: {
    message: "A password link cannot be made for a suspended account.",
    next_step: "Restore the account first.",
  },
  targets_missing: {
    message: "The edit leaves out a channel or language this post already has.",
    next_step: "Keep all of its channels and languages, then save again.",
    agent_next_step: "Call update_post again; it keeps the post's channels and languages.",
  },
  template_cap: {
    message: "The workspace has the most templates it can hold.",
    next_step: "Delete one you no longer use.",
  },
  template_exists: { message: "A template with this name already exists.", next_step: "Use another name." },
  template_has_no_variant: {
    message: "This draft has nothing to post yet.",
    next_step: "Add text and a channel to it in the composer.",
  },
  template_needs_file: {
    message: "This draft needs a file before it can repeat.",
    next_step: "Add one in the composer.",
  },
  token_reused: { message: "This link can no longer be used.", next_step: "Ask for a new link." },
  undo_expired: {
    message: "The time to undo this has passed.",
    next_step: "Open the post and make the change again.",
  },
  undo_window_closed: {
    message: "The time to take back your decision has passed.",
    next_step: "Unschedule the post if it has not been sent.",
    agent_next_step: "Call unschedule_post if it has not been sent.",
  },
  unknown_media: {
    message: "A file named here is not in this workspace's library.",
    next_step: "Choose a file from the library.",
    agent_next_step: "Call find_media for the file ids.",
  },
  unsent_unreachable: {
    message: "The channels still waiting for this post cannot be reached.",
    next_step: "Reconnect one of them, then copy the post again. The others already have it or will get it.",
    agent_next_step: "Call list_channels to see which needs a person.",
  },
  unsupported_type: { message: "This file type is not supported.", next_step: "Choose a photo or a video." },
  unusable: { message: "This link can no longer be used.", next_step: "Ask for a new link." },
  use_edit: {
    message: "This post is already on the network.",
    next_step: "Edit the published post, or duplicate it.",
    agent_next_step: "The network still shows what was published. Ask a person to edit the post in Shoutory.",
  },
  use_leave: { message: "You cannot remove yourself here.", next_step: "Leave the workspace instead." },
  used: { message: "This invitation was already used.", next_step: "Sign in, or ask for a new invitation." },
  utm_preset_exists: { message: "A preset with this name already exists.", next_step: "Use another name." },
  variable_unresolved: {
    message: "A variable in the text has no value.",
    next_step: "Add its value, or remove the double braces.",
    agent_next_step: "Check the post with validate_post.",
  },
  variant_has_history: {
    message: "A channel you removed already has a posting record.",
    next_step: "Keep the channel, or delete its post from there.",
  },
  variant_invalid: {
    message: "Some channels need changes before this can be sent.",
    next_step: "Open the post and fix what each channel lists.",
    agent_next_step: "Check the post with validate_post and fix what it lists.",
  },
  version_changed: {
    message: "Someone changed this since you opened it.",
    next_step: "Look at it as it is now, then make your change.",
    agent_next_step: "Read it again, then send the new version.",
  },
  version_conflict: {
    message: "This row changed since you opened it.",
    next_step: "Look at the row as it is now, then edit it again.",
  },
  workspace_archived: {
    message: "The workspace is archived, so it is view only.",
    next_step: "Ask an Owner to restore it.",
  },
  workspace_cap: {
    message: "This person can reach too many workspaces for this to be done at once.",
    next_step: "Remove them from some workspaces first.",
  },
  workspace_deletion_pending: {
    message: "The workspace is set to be deleted.",
    next_step: "Ask an Owner to restore it.",
  },
  workspace_owner: {
    message: "This person owns a workspace in the organization.",
    next_step: "Give the workspace another Owner first.",
  },
  import_wrong_state: {
    message: "The import is at a step where this cannot be done.",
    next_step: "Look at the import again to see where it is.",
  },
  target_wrong_state: {
    message: "The kind of a chat target cannot be changed.",
    next_step: "Add a new target of the other kind.",
  },
  webhook_wrong_state: {
    message: "The webhook is on or off in a way that does not allow this.",
    next_step: "Look at the webhook again to see its state.",
    agent_next_step: "Call list_webhooks to see its state.",
  },
  ai_generation_unknown: {
    message: "This post names an AI answer that is not one of this workspace's.",
    next_step: "Open the post again, then make your change.",
    agent_next_step: "Send the draft without the AI mark, and the post keeps the one it has.",
  },
  ai_mark_needs_person: {
    message: "Only a signed-in person can take the AI mark off a post.",
    next_step: "Ask a person to remove it in Shoutory.",
    agent_next_step: "Send the draft without the AI mark, and the post keeps the one it has.",
  },
  ai_busy: {
    message: "You have two AI requests still running here.",
    next_step: "Wait for one to finish, then try again.",
  },
  ai_credit_cap_reached: {
    message: "Today's limit for AI is used up.",
    next_step: "AI features start again tomorrow, or raise the limit.",
  },
  ai_key_gone: {
    message: "The AI key for this request can no longer be used.",
    next_step: "Try again, or add a key.",
  },
  ai_key_not_granted: {
    message: "The organization's AI key no longer serves this workspace.",
    next_step: "Add a key here, or ask an organization Owner or Admin to share one.",
  },
  ai_no_key: {
    message: "No AI key serves the chosen provider.",
    next_step: "Add a key, or choose another provider.",
  },
  ai_not_chosen: {
    message: "No provider and model are chosen for this request.",
    next_step: "Choose a provider and a model, then try again.",
  },
  ai_off: {
    message: "AI is off in this workspace.",
    next_step: "Ask an Owner to turn it on.",
  },
  ai_answer_lost: {
    message: "The answer was lost, and the request was counted.",
    next_step: "Trying again is a new request.",
  },
  ai_key_refused: {
    message: "The AI provider refused the key. Nothing in your post changed.",
    next_step: "Ask whoever manages the AI key to check it.",
  },
  ai_no_answer: {
    message: "The AI provider did not answer. Nothing in your post changed.",
    next_step: "Try again in a moment.",
  },
  ai_request_reused: {
    message: "This request id was already used for another text.",
    next_step: "Ask again as a new request.",
  },
  ai_still_running: {
    message: "Your request is still running.",
    next_step: "Try again in a moment.",
  },
  ai_price_changed: {
    message: "The cost has changed, so nothing was sent.",
    next_step: "Check the new figure above, then try again.",
  },
  ai_text_too_long: {
    message: "This text is too long for the assistant.",
    next_step: "Shorten it, then try again.",
  },
  ai_writing_off: {
    message: "The writing assistant is not on for this workspace.",
    next_step: "Write the text yourself.",
  },
  rank_too_low: {
    message: "Your role does not allow this change.",
    next_step: "Ask an Owner to make it.",
    agent_next_step: "Ask a person who is an Owner to do it.",
  },
  admin_required: { message: "Only an Owner or Admin can change this.", next_step: "Ask one of them." },
  approval_never_needed: {
    message: "An Owner or Admin never needs approval.",
    next_step: "Change their role first if their posts must be approved.",
  },
  not_a_member: { message: "This person is not a member here.", next_step: "Look at the members again." },
  owner_not_removable: {
    message: "The Owner cannot be removed here.",
    next_step: "Move the ownership to someone else first.",
  },
  owner_role_fixed: {
    message: "The Owner's role cannot be changed here.",
    next_step: "Move the ownership to someone else instead.",
  },
  owner_transfer_only: { message: "Only the Owner can move the ownership.", next_step: "Ask the Owner." },
  pending_invitation_cap: {
    message: "The most invitations are already waiting.",
    next_step: "Cancel one that is no longer needed.",
  },
  owned_organization_cap: {
    message: "You already own the most organizations allowed.",
    next_step: "Delete one you no longer use.",
  },
  organization_workspace_cap: {
    message: "The organization has the most workspaces it can hold.",
    next_step: "Delete a workspace you no longer use.",
  },
  sso_domain_cap: {
    message: "The organization has the most domains it can hold.",
    next_step: "Use one of the domains already added.",
  },
  domain_taken: {
    message: "This domain cannot be verified for your organization.",
    next_step: "Use a domain that only your organization controls.",
  },
  sso_mapping_cap: { message: "The most group rules are already set.", next_step: "Remove one first." },
  admin_mapping_off: {
    message: "Groups cannot give the Admin role yet.",
    next_step: "Turn on “Let a group give the Admin role” first.",
  },
  too_many_rows: { message: "This range is too large to export.", next_step: "Choose a shorter range." },
  too_many_workspaces: {
    message: "The organization has too many workspaces to show in one log.",
    next_step: "Open the log of one workspace.",
  },
  bot_in_use: {
    message: "This bot is already being connected somewhere else.",
    next_step: "Use another bot, or try again later.",
  },
  bot_cannot_post: {
    message: "The bot cannot post there yet.",
    next_step: "Allow the bot to post there, then check again.",
  },
  channel_not_disabled: {
    message: "This channel is not turned off.",
    next_step: "Look at the channel again to see how it is now.",
  },
  upload_collided: {
    message: "The same file was deleted while this one was arriving.",
    next_step: "Upload it again.",
    agent_next_step: "Call create_upload_link for a new upload.",
  },
  upload_mismatch: {
    message: "This upload was already set up in another way.",
    next_step: "Start the upload again.",
  },
  cursor_expired: {
    message: "This page was open too long to continue the list.",
    next_step: "Ask for the list again from its start.",
    agent_next_step: "Ask for the first page again without a cursor.",
  },
  publish_resolve_needed: {
    message: "This post may be on the network, so you cannot stop it.",
    next_step: "Ask its author, an Admin or an Owner to stop it.",
  },
  queue_cap: {
    message: "The workspace has the most queues it can hold.",
    next_step: "Delete a queue you no longer use.",
  },
  recurrence_cap: {
    message: "The workspace has the most repeating posts it can hold.",
    next_step: "Delete one you no longer use.",
  },
  not_cancellable: {
    message: "This can no longer be cancelled.",
    next_step: "Look at it again to see how it is now.",
    agent_next_step: "Call get_post_status.",
  },
  resolution_not_allowed: {
    message: "This choice does not fit the post as it is now.",
    next_step: "Look at the post again and choose from what is offered now.",
  },
  share_link_cap: {
    message: "The most share links are already open.",
    next_step: "Cancel a link you no longer need.",
  },
  notification_target_cap: {
    message: "The most chat targets are already set up.",
    next_step: "Remove one first.",
  },
  export_limit: {
    message: "There are too many exports that have not expired yet.",
    next_step: "Use one of them, or ask again after the oldest one expires.",
  },
  scope_missing: {
    message: "This key or app was not given the permission this needs.",
    next_step: "Create a key that has it, or connect the app again and allow it.",
    agent_next_step: "Ask the person to connect this app again and allow it.",
  },
  api_key_cap: {
    message: "The most active API keys are already made.",
    next_step: "Revoke one you no longer use.",
  },
  api_key_field_out_of_range: {
    message: "One of the key's fields is empty or too long.",
    next_step: "Check the name and the other fields, then try again.",
  },
  api_key_expiry_out_of_range: {
    message: "The expiry date is outside what is allowed.",
    next_step: "Choose a date within the allowed range.",
  },
  key_not_active: { message: "This key is no longer active.", next_step: "Create a new key." },
  copy_still_reporting: {
    message: "This copy of Shoutory is still running.",
    next_step: "Stop it first, then dismiss it.",
  },
  break_glass_not_owner: {
    message: "Only an Owner can be an emergency Owner.",
    next_step: "Choose an Owner.",
  },
  no_sender_address: { message: "No sender address is saved.", next_step: "Save a sender address first." },
  logo_unsuitable: {
    message: "This picture cannot be used as a logo.",
    next_step: "Choose a small PNG or JPEG.",
  },
  typed_name_mismatch: {
    message: "The name you typed does not match.",
    next_step: "Type the name exactly as it is shown.",
  },
  personal_organization: {
    message: "Your personal organization cannot be deleted by itself.",
    next_step: "Delete your account instead.",
  },
  team_organization_only: {
    message: "A personal organization has no organization keys.",
    next_step: "Add the key in a workspace instead.",
  },
  new_owner_not_member: {
    message: "The person you chose is not in every workspace this key reaches.",
    next_step: "Choose someone who is.",
  },
  approver_not_eligible: {
    message: "A person or role in a step cannot approve posts.",
    next_step: "Choose approvers who can.",
  },
  template_not_draft: { message: "Only a draft can be repeated.", next_step: "Choose a draft." },
  nothing_changed: {
    message: "Nothing in this draft is different from the published post.",
    next_step: "Change something before you send the edit.",
  },
  unknown_zone: { message: "This time zone is not known.", next_step: "Choose a time zone from the list." },
  snippet_kind_fixed: { message: "A saved snippet cannot change its kind.", next_step: "Make a new one." },
  flag_unknown: {
    message: "This feature switch does not exist or has been retired.",
    next_step: "Look at the list of feature switches again.",
  },
  address_refused: {
    message: "This email address cannot be used here.",
    next_step: "Use an account with another email address.",
  },
  unverified: {
    message: "Your sign-in account has not confirmed this email address.",
    next_step: "Confirm it there, or sign in another way.",
  },
  not_linked: {
    message: "That sign-in could not be connected to an account.",
    next_step: "Confirm your email or reset your password, then try again.",
  },
  closed: {
    message: "Sign-up is closed on this installation.",
    next_step: "Ask the person who runs it for an invitation.",
  },
  state: { message: "Your sign-in expired.", next_step: "Start again from the sign-in page." },
  denied: { message: "The sign-in was cancelled.", next_step: "Sign in again when you are ready." },
  provider_refused: {
    message: "The sign-in was not accepted.",
    next_step: "Try again, or sign in another way.",
  },
  throttled: {
    message: "Too many attempts in a short time.",
    next_step: "Wait a few minutes, then try again.",
  },
  unavailable: { message: "Shoutory is not reachable right now.", next_step: "Try again in a moment." },
  no_access: {
    message: "This sign-in does not give you access.",
    next_step: "Ask an Owner of your organization.",
  },
  link_expired: { message: "Your sign-in expired.", next_step: "Start again from the sign-in page." },
  connect_start_again: {
    message: "This connection took too long or was already used.",
    next_step: "Start it again from your channels.",
  },
  connect_not_accepted: {
    message: "The server did not accept this sign-in.",
    next_step: "Start the connection again from your channels.",
  },
  connect_refused: {
    message: "This connection was not allowed.",
    next_step: "Start again from your channels.",
  },
  connect_failed: {
    message: "The connection could not be finished.",
    next_step: "Try again in a few minutes.",
  },
  connect_provider_error: {
    message: "The network stopped the connection.",
    next_step: "Read what it said, then start again.",
  },
  connect_sign_in: {
    message: "Your session ended during the connection.",
    next_step: "Sign in and start again.",
  },
  connect_rate_limited: {
    message: "Too many connection attempts.",
    next_step: "Wait a few minutes, then start again.",
  },
  connect_unavailable: { message: "Connecting is not available right now.", next_step: "Try again later." },
  connect_wrong_account: {
    message: "This is a different account from the one connected here.",
    next_step: "Sign in with the channel's account and try again.",
  },
  account_not_found: {
    message: "We could not find that account.",
    next_step: "Check the name and try again.",
  },
  instance_unsupported: {
    message: "That server does not run a platform Shoutory can connect to.",
    next_step: "Check the address.",
  },
  instance_refused: {
    message: "That server did not let Shoutory connect.",
    next_step: "Ask the people who run it.",
  },
  host_mismatch: {
    message: "This channel was connected on another server.",
    next_step: "Leave the server empty, or type the one the channel is on.",
  },
  channels_required: { message: "This row names no channel.", next_step: "Name at least one channel." },
  bad_date: {
    message: "The date is not written as the file expects.",
    next_step: "Write it in the form shown.",
  },
  bad_time: {
    message: "The time is not written as the file expects.",
    next_step: "Write it in the form shown.",
  },
  bad_fold: {
    message: "The fold column has a value that cannot be read.",
    next_step: "Write earlier or later, or leave it empty.",
  },
  invalid_local: {
    message: "This date and time cannot be read.",
    next_step: "Choose the date and time again.",
    agent_next_step: "Send the time in the form the tool describes.",
  },
  bad_zone: { message: "The time zone name is not known.", next_step: "Use a name like Europe/Berlin." },
  invalid_zone: { message: "This time zone is not known.", next_step: "Choose a time zone from the list." },
  local_time_nonexistent: {
    message: "This time does not exist on that day, because the clocks move forward.",
    next_step: "Choose another time.",
  },
  local_time_ambiguous: {
    message: "This time happens twice on that day, because the clocks move back.",
    next_step: "Choose the earlier or the later one.",
  },
  text_has_nul: {
    message: "The text holds a character that cannot be stored.",
    next_step: "Remove that character.",
  },
  mixed_media: { message: "A post cannot mix images and videos.", next_step: "Keep one kind." },
  too_many_labels: {
    message: "This row names more labels than a post can hold.",
    next_step: "Remove some labels.",
  },
  text_too_long: {
    message: "The text is longer than a channel allows.",
    next_step: "Shorten it for that channel.",
    agent_next_step: "Shorten it, then check with validate_post.",
  },
  text_empty: { message: "The post has no text and no file.", next_step: "Add text or a file." },
  parts_too_long: {
    message: "A part of the thread is longer than a channel allows.",
    next_step: "Shorten that part.",
  },
  media_too_large: {
    message: "The files are too large together for a channel.",
    next_step: "Use smaller files or fewer of them.",
  },
  media_too_long: {
    message: "The alt text is longer than a channel allows.",
    next_step: "Shorten the alt text.",
  },
  media_empty: {
    message: "A channel needs a photo or video for this kind of post.",
    next_step: "Add a file for that channel.",
  },
  settings_undeclared: { message: "The channel has no such setting.", next_step: "Leave that setting out." },
  settings_type: {
    message: "A setting has a value the channel does not take.",
    next_step: "Use a value the channel accepts.",
  },
  not_importable: {
    message: "This row cannot be imported.",
    next_step: "Check the row and upload the file again.",
  },
  text_or_media_required: { message: "This row has no text and no file.", next_step: "Add one of them." },
  too_many_media_urls: {
    message: "This row has more file links than allowed.",
    next_step: "Remove some links.",
  },
  library_edit_required: {
    message: "You cannot add files to the library, so linked files cannot be fetched.",
    next_step: "Remove the links, or ask someone who can add files.",
  },
  posts_edit_required: {
    message: "Your role does not allow you to create posts.",
    next_step: "Ask an Owner or Admin for access.",
  },
  fetch_timeout: {
    message: "A link took too long to answer.",
    next_step: "Upload the file instead of linking it.",
  },
  media_fetch_failed: {
    message: "The files of this row were not ready in time.",
    next_step: "Upload the import file again to fetch them again.",
  },
  pending_uploads_full: {
    message: "Too many files are waiting to be processed.",
    next_step: "Wait a few minutes, then add more.",
  },
  budget_exceeded: {
    message: "This import file already fetched the most linked data it may.",
    next_step: "Upload the remaining files yourself.",
  },
  queue_choice_required: {
    message: "More than one queue holds these channels.",
    next_step: "Write a date and time for this row.",
    agent_next_step: "Call schedule_post with a time in at.",
  },
  no_queue: {
    message: "No queue holds all the channels of this post.",
    next_step: "Choose a date and time, or set up a queue for them.",
    agent_next_step: "Call schedule_post with a time in at, or ask a person to set up the queue.",
  },
  queue_choice: {
    message: "The post fits more than one queue, or its queue is paused.",
    next_step: "Choose a date and time.",
    agent_next_step: "Call schedule_post with a time in at.",
  },
  fetching_off: {
    message: "This server does not fetch links.",
    next_step: "Remove the links, or add the files yourself.",
  },
  already_on_hold: {
    message: "This post is already on hold.",
    next_step: "Look at the post again to see how it is now.",
  },
  not_utf8: {
    message: "The file is not UTF-8 text.",
    next_step: "Save it as CSV UTF-8, then upload it again.",
  },
  contains_nul: {
    message: "The file holds a character that cannot be read.",
    next_step: "Save it again as CSV UTF-8 from a spreadsheet, then upload it.",
  },
  malformed_csv: {
    message: "The file is not a well-formed CSV file.",
    next_step: "Open it in a spreadsheet, save it as CSV UTF-8, then upload it.",
  },
  file_too_many_rows: {
    message: "The file has more rows than one import takes.",
    next_step: "Split it and upload the parts one after another.",
  },
  record_too_large: {
    message: "A row of the file is too large to read.",
    next_step: "Shorten that row, then upload the file again.",
  },
  export_too_large: {
    message: "There are too many posts for one file.",
    next_step: "Narrow the list with a filter, then export again.",
  },
  no_rows: {
    message: "The file has no rows to import.",
    next_step: "Add rows under the first line, then upload it again.",
  },
  no_known_column: {
    message: "The first line of the file does not match the template.",
    next_step: "Use the column names of the template.",
  },
  missing_column: {
    message: "A column the import needs is missing from the file.",
    next_step: "Add it under its name in the template.",
  },
  unknown_column: {
    message: "The file has a column the template does not have.",
    next_step: "Remove it or use a name from the template.",
  },
  repeated_column: {
    message: "A column appears more than once in the file.",
    next_step: "Keep each column once.",
  },
  http_not_allowed: {
    message: "A feed address must use https.",
    next_step: "Use the https address of the feed.",
  },
  not_a_feed: {
    message: "The address does not give an RSS or Atom feed.",
    next_step: "Use the address of the feed itself.",
  },
  error_status: {
    message: "The site answered the feed address with an error.",
    next_step: "Check the address, or try again later.",
  },
  encoded_reply: {
    message: "The site sent the feed in a form that cannot be read.",
    next_step: "Use another feed address of the site.",
  },
  range_invalid: {
    message: "The end of the range comes before its start.",
    next_step: "Choose a start that is earlier than the end.",
  },
  range_too_long: {
    message: "The range is longer than one check covers.",
    next_step: "Choose a shorter range.",
  },
  outside_retention: {
    message: "The range starts before the oldest records still kept.",
    next_step: "Choose a later start.",
  },
  weekend_days_invalid: {
    message: "The weekend days are not a valid choice.",
    next_step: "Choose each day once, from the days of the week.",
  },
  week_start_out_of_range: {
    message: "The first day of the week is not a day of the week.",
    next_step: "Choose one of the seven days.",
  },
  own_post: {
    message: "You wrote this post or sent it for approval, so another approver must decide it.",
    next_step: "Ask another approver.",
    agent_next_step: "Ask another approver to decide it.",
  },
  not_publish: {
    message: "Only requests to publish can be approved in a group.",
    next_step: "Decide an edit or a removal on its own.",
  },
  domain_records_too_large: {
    message: "The domain has more records than can be read.",
    next_step: "Remove text records you no longer need from the domain, then check again.",
  },
  account_not_connectable: {
    message: "This account cannot be connected here.",
    next_step: "Connect another account, or ask the person who runs Shoutory.",
  },
  "file.type_mismatch": {
    message: "The content of the file does not match its type.",
    next_step: "Save it again in the right format, then upload it.",
  },
  "file.unsupported_type": {
    message: "This file type is not supported.",
    next_step: "Choose a photo or a video.",
  },
  "file.pixel_limit": {
    message: "The picture has too many pixels.",
    next_step: "Make it smaller, then upload it again.",
  },
  "file.too_long": {
    message: "The video is longer than allowed.",
    next_step: "Shorten it, then upload it again.",
  },
  "file.corrupt": {
    message: "The file is damaged and cannot be read.",
    next_step: "Export it again, then upload it.",
  },
  "file.timeout": {
    message: "Preparing the file took too long.",
    next_step: "Upload a smaller or shorter file.",
  },
  "file.processing_failed": {
    message: "The file could not be prepared.",
    next_step: "Save it again in another format, then upload it.",
  },
  "file.too_large": { message: "The file is larger than allowed.", next_step: "Choose a smaller one." },
  "text.too_long": {
    message: "The text is longer than this channel allows.",
    next_step: "Shorten it for this channel.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "parts.too_long": {
    message: "A part of the thread is longer than this channel allows.",
    next_step: "Shorten that part.",
    agent_next_step: "Ask a person to fix the thread in Shoutory.",
  },
  "media.too_long": {
    message: "The alt text is longer than this channel allows.",
    next_step: "Shorten the alt text.",
    agent_next_step: "Ask a person to shorten the alt text in Shoutory.",
  },
  "text.variable_unresolved": {
    message: "A variable in the text has no value.",
    next_step: "Add its value, or remove the double braces.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "parts.variable_unresolved": {
    message: "A variable in the text has no value.",
    next_step: "Add its value, or remove the double braces.",
    agent_next_step: "Ask a person to fix the thread in Shoutory.",
  },
  "text.empty": {
    message: "The post has no text and no file.",
    next_step: "Add text or a file.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "media.empty": {
    message: "This channel needs a photo or video for this kind of post.",
    next_step: "Add a file for this channel.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "post_type.unsupported": {
    message: "This channel does not take this kind of post.",
    next_step: "Change the kind of post, or remove the channel.",
    agent_next_step:
      "Change the files with update_post, then check with validate_post. Removing the channel needs a person.",
  },
  "media.too_many": {
    message: "This channel takes fewer files than the post has.",
    next_step: "Remove some files for this channel.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "media.too_large": {
    message: "The files are too large together for this channel.",
    next_step: "Use smaller files or fewer of them.",
    agent_next_step: "Fix it with update_post, then check with validate_post.",
  },
  "media.media_unavailable": {
    message: "A file cannot be used on this channel.",
    next_step: "Remove it or choose another file.",
    agent_next_step: "Call find_media for a file that is ready.",
  },
  "settings.settings_undeclared": {
    message: "This channel does not have one of the settings given.",
    next_step: "Remove that setting.",
    agent_next_step: "Ask a person to fix the channel's settings in Shoutory.",
  },
  "settings.settings_type": {
    message: "A setting of this channel has a value it does not take.",
    next_step: "Choose another value for it.",
    agent_next_step: "Ask a person to fix the channel's settings in Shoutory.",
  },
  "settings.too_long": {
    message: "A setting of this channel is longer than it allows.",
    next_step: "Shorten that setting.",
    agent_next_step: "Shorten it with update_post, then check with validate_post.",
  },
  "local_due.invalid_local": {
    message: "The date and time are not in the expected form.",
    next_step: "Enter the date and time again.",
    agent_next_step: "Send the time in the form the tool describes.",
  },
  "local_due.invalid_zone": {
    message: "This time zone is not known.",
    next_step: "Choose a time zone from the list.",
  },
  "local_due.local_time_nonexistent": {
    message: "This time does not exist on that day, because the clocks move forward.",
    next_step: "Choose another time.",
    agent_next_step: "Call schedule_post with another time.",
  },
  "local_due.local_time_ambiguous": {
    message: "This time happens twice on that day, because the clocks move back.",
    next_step: "Choose the earlier or the later one.",
  },
  "local_due.in_the_past": {
    message: "This time has already passed.",
    next_step: "Choose a later time.",
    agent_next_step: "Call schedule_post with a later time.",
  },
  duplicate_channel: {
    message: "This row names the same channel twice.",
    next_step: "Name each channel once.",
  },
  edit_target_unknown: {
    message: "The edit names a channel or language this post does not have.",
    next_step: "Keep only the channels and languages of the post.",
  },
};
