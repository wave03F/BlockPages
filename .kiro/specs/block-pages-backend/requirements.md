# Requirements Document

## Introduction

Block Pages is a block-based content management system (similar in concept to Notion). This document specifies the backend REST API for the company programming test (Backend). The stack is Node.js (Express) with a SQL database.

The system covers user registration with Super Admin activation, token-based login, role-based access control, page management with sharing and publishing, six block types with per-type validation, block move/delete/restore, optimistic locking, per-block edit history, full-text search, and the optional items (real-time notifications, API documentation, unit tests, Docker Compose). It also covers the deliverables: full deployment, a GitHub repository, and seeded test accounts.

### Assumptions

The test brief leaves the following points open. These requirements fix them so they can be verified:

- Tokens are JSON Web Tokens (JWT) with a 24-hour lifetime.
- Pagination defaults to 20 items per page, with a maximum of 100.
- A Toggle_Block at the top level of a Page or inside a Page-level container has Nesting_Level 1. Each Toggle_Block placed directly inside another Toggle_Block has a Nesting_Level one greater. The maximum Nesting_Level is 3.
- A Page has exactly one Owner (the creator). Ownership transfer is out of scope.
- Image files are stored on the server file system or a mounted volume. Object storage is out of scope.
- Real-time notifications use Server-Sent Events (SSE).

## Glossary

- **System**: The Block Pages backend application (Express API, SQL database, and supporting services).
- **API**: The HTTP REST interface exposed by the System.
- **User**: A person with a registered account in the System.
- **Super_Admin**: A User with the role that manages all Users and all Pages.
- **General_User**: A User with the role that creates and manages own Pages and shares Pages with other Users.
- **Activation_Status**: The state of a User account, either `pending` or `active`.
- **Auth_Service**: The System component that handles registration, login, and token verification.
- **Token**: A signed bearer credential (JWT) returned at login and sent with API calls.
- **User_Service**: The System component that lets a Super_Admin manage User accounts.
- **Permission_Guard**: The System component that checks, on every API request, whether the requester may perform the requested action on the requested resource.
- **Page**: A document that has a title, an Owner, a sharing list, a publish setting, and an ordered tree of Blocks.
- **Owner**: The User who created a Page.
- **Page_Service**: The System component that manages Pages.
- **Collaborator**: A User, other than the Owner, who has been granted access to a Page with a Share_Role.
- **Share_Role**: The access level granted to a Collaborator, either `editor` (can edit) or `viewer` (read-only).
- **Editor**: A Collaborator whose Share_Role is `editor`.
- **Viewer**: A Collaborator whose Share_Role is `viewer`.
- **Published_Page**: A Page whose publish setting is true.
- **Block**: A content unit within a Page. A Block has a type, a type-specific data payload, a parent, a position, and a version number.
- **Block_Type**: One of `heading`, `text`, `post`, `image`, `checklist`, `toggle`.
- **Heading_Block**: A Block of type `heading` with a level (1 to 3) and text.
- **Text_Block**: A Block of type `text` with a text body.
- **Post_Block**: A Block of type `post` with a title, a body, tags, an author name, and a created date.
- **Image_Block**: A Block of type `image` with an image URL, alt text, and a caption.
- **Checklist_Block**: A Block of type `checklist` with a list of items, each having text and a done flag.
- **Toggle_Block**: A Block of type `toggle` with a title, a collapsed flag, and child Blocks.
- **Block_Service**: The System component that creates, updates, moves, deletes, and restores Blocks.
- **Block_Tree**: The ordered, hierarchical arrangement of the Blocks of a Page.
- **Nesting_Level**: The count of Toggle_Blocks in the ancestor chain of a Toggle_Block, including the Toggle_Block itself.
- **Position_Key**: A lexicographically sortable string stored on each Block that determines its order among sibling Blocks.
- **Ordering_Service**: The System component that generates Position_Keys.
- **Descendant**: Any Block that is a child, or a child of a child at any depth, of a given Block.
- **Version**: An integer on each Block that increases by 1 on every successful update.
- **Conflict_Response**: An HTTP 409 response indicating that the submitted Version does not match the stored Version.
- **Soft_Deleted_Block**: A Block, together with its Descendants, that has been marked deleted but not yet permanently removed.
- **Restore_Window**: The 7-day period after deletion during which a Soft_Deleted_Block can be restored.
- **Edit_History**: The per-Block record of edits, each entry holding the editor, the timestamp, the data before the edit, and the data after the edit.
- **Upload_Service**: The System component that accepts and stores image files.
- **Image_File**: A file uploaded through the Upload_Service.
- **Search_Service**: The System component that performs full-text search over Blocks.
- **Notification_Service**: The System component that pushes real-time events to connected clients.
- **API_Documentation**: An OpenAPI (Swagger) specification or a Postman collection describing the API.
- **Seed_Script**: A script that inserts the initial Super_Admin and General_User test accounts.
- **Deployment**: The publicly reachable running instance of the System.

## Requirements

### Requirement 1: User Registration

**User Story:** As a visitor, I want to register an account, so that I can request access to the system.

#### Acceptance Criteria

1. WHEN a registration request containing a username, an email, and a password is received, THE Auth_Service SHALL create a User with role General_User and Activation_Status `pending`.
2. IF the username is shorter than 4 characters or longer than 20 characters, THEN THE Auth_Service SHALL reject the registration with HTTP 400 and a message identifying the username field.
3. IF the email is not a syntactically valid email address, THEN THE Auth_Service SHALL reject the registration with HTTP 400 and a message identifying the email field.
4. IF the email already belongs to an existing User, THEN THE Auth_Service SHALL reject the registration with HTTP 409 and a message identifying the email field.
5. IF the password is shorter than 8 characters, THEN THE Auth_Service SHALL reject the registration with HTTP 400 and a message identifying the password field.
6. WHEN a User is created, THE Auth_Service SHALL store the password as a salted hash produced by an adaptive hashing algorithm (bcrypt or argon2).
7. THE Auth_Service SHALL exclude the password and the password hash from every API response.
8. THE System SHALL enforce email uniqueness with a unique constraint in the SQL database, evaluated case-insensitively.
9. WHEN a registration succeeds, THE Auth_Service SHALL respond with HTTP 201 and the created User profile with Activation_Status `pending`.

### Requirement 2: Login and Token Issuance

**User Story:** As a registered user, I want to log in with my email and password, so that I can call the API with a token.

#### Acceptance Criteria

1. WHEN a login request containing a valid email and the matching password is received for a User with Activation_Status `active`, THE Auth_Service SHALL respond with HTTP 200 and a Token that expires 24 hours after issuance.
2. IF the email does not match any User or the password does not match, THEN THE Auth_Service SHALL respond with HTTP 401 and a generic message that does not reveal which of the two values was wrong.
3. IF a login request is received for a User with Activation_Status `pending`, THEN THE Auth_Service SHALL respond with HTTP 403 and a message stating that the account is awaiting activation.
4. THE Token SHALL carry the User identifier and the User role.
5. IF a request to a protected endpoint carries a missing, malformed, tampered, or expired Token, THEN THE API SHALL respond with HTTP 401.
6. IF a request carries a valid Token for a User whose Activation_Status is `pending` or whose account has been deleted, THEN THE API SHALL respond with HTTP 401.
7. WHEN a valid Token is presented, THE Auth_Service SHALL read the User role and Activation_Status from the database for the request instead of trusting the Token alone.

### Requirement 3: Super Admin User Management

**User Story:** As a Super_Admin, I want to activate, edit, and delete users, so that I control who can use the system.

#### Acceptance Criteria

1. WHEN a Super_Admin requests the User list, THE User_Service SHALL return a paginated list of Users including each Activation_Status.
2. WHERE the request includes an Activation_Status filter, THE User_Service SHALL return only Users matching that status.
3. WHEN a Super_Admin activates a `pending` User, THE User_Service SHALL set the Activation_Status of that User to `active`.
4. WHEN a Super_Admin edits a User, THE User_Service SHALL update the username, email, role, or Activation_Status supplied in the request, applying the same validation rules as Requirement 1.
5. WHEN a Super_Admin deletes a User, THE User_Service SHALL remove the User account and revoke access to the System for that User.
6. WHEN a User is deleted, THE User_Service SHALL delete the Pages owned by that User together with their Blocks.
7. WHEN a User is deleted, THE User_Service SHALL remove the sharing entries that grant that User access to other Pages.
8. IF a requester whose role is not Super_Admin calls a User management endpoint, THEN THE Permission_Guard SHALL respond with HTTP 403.
9. IF a Super_Admin attempts to delete or deactivate the own account, THEN THE User_Service SHALL reject the request with HTTP 400.
10. IF the target User of a User management request does not exist, THEN THE User_Service SHALL respond with HTTP 404.

### Requirement 4: Role-Based Access Control

**User Story:** As a system owner, I want permissions enforced on the backend for every API call, so that users never see data they have no right to see.

#### Acceptance Criteria

1. WHEN any API request that accesses a Page or a Block is received, THE Permission_Guard SHALL evaluate the permissions of the requester on the target Page before the action is executed.
2. THE Permission_Guard SHALL grant a Super_Admin read, edit, share, publish, and delete permission on every Page.
3. THE Permission_Guard SHALL grant the Owner read, edit, share, publish, and delete permission on the owned Page.
4. THE Permission_Guard SHALL grant an Editor read and edit permission on the Page for which the Editor was granted access.
5. THE Permission_Guard SHALL grant a Viewer read permission only on the Page for which the Viewer was granted access.
6. IF a requester has no permission to read a Page, THEN THE API SHALL respond with HTTP 404 and no data about the Page, so that the existence of the Page is not disclosed.
7. IF a requester has read permission but lacks the permission required for the requested action, THEN THE API SHALL respond with HTTP 403.
8. THE API SHALL restrict Page sharing and publish setting changes to the Owner and Super_Admin.
9. WHEN a Block identifier is supplied in a request, THE Permission_Guard SHALL resolve the Page that contains the Block and apply the permissions of that Page.
10. WHEN a request moves a Block to another Page, THE Permission_Guard SHALL require edit permission on both the source Page and the destination Page.
11. THE Permission_Guard SHALL apply identical checks to the Edit_History, Search_Service, Notification_Service, and Upload_Service endpoints as to the Page and Block endpoints.

### Requirement 5: Page Creation

**User Story:** As a General_User, I want to create pages, so that I can organize my content.

#### Acceptance Criteria

1. WHEN an authenticated User submits a Page title, THE Page_Service SHALL create a Page owned by that User with an empty Block_Tree, an empty sharing list, and the publish setting false.
2. IF the Page title is empty or longer than 200 characters, THEN THE Page_Service SHALL reject the request with HTTP 400.
3. WHEN a Page is created, THE Page_Service SHALL respond with HTTP 201 and the created Page including a unique identifier, the Owner identifier, and creation and update timestamps.

### Requirement 6: Page Listing

**User Story:** As a User, I want to list the pages I can access, so that I can find and open them.

#### Acceptance Criteria

1. WHEN an authenticated User requests the Page list, THE Page_Service SHALL return only Pages that the User owns or has been granted access to as a Collaborator.
2. WHEN a Super_Admin requests the Page list, THE Page_Service SHALL return all Pages.
3. THE Page_Service SHALL paginate the Page list using `page` and `limit` parameters, with a default `limit` of 20 and a maximum `limit` of 100.
4. THE Page_Service SHALL include in the Page list response the total item count, the current page number, the limit, and the total page count.
5. IF the `limit` parameter exceeds 100 or either pagination parameter is not a positive integer, THEN THE Page_Service SHALL respond with HTTP 400.
6. THE Page_Service SHALL order the Page list by last update time, newest first, with the Page identifier as a tiebreaker so that pagination is stable.
7. THE Page_Service SHALL indicate for each listed Page the role of the requester (owner, editor, viewer, or admin).
8. THE Page_Service SHALL omit the Block_Tree from Page list items.

### Requirement 7: Page Retrieval by Identifier

**User Story:** As a User, I want to open a page with all of its blocks as an ordered tree, so that I can read and render the content.

#### Acceptance Criteria

1. WHEN a requester with read permission requests a Page by identifier, THE Page_Service SHALL return the Page with all non-deleted Blocks as a Block_Tree.
2. THE Page_Service SHALL return each Block with its type, data payload, Version, and a `children` array.
3. THE Page_Service SHALL order sibling Blocks ascending by Position_Key in the Block_Tree.
4. THE Page_Service SHALL exclude Soft_Deleted_Blocks and their Descendants from the Block_Tree.
5. IF the Page does not exist or the requester has no read permission, THEN THE Page_Service SHALL respond with HTTP 404.
6. THE Page_Service SHALL load the Block_Tree using a number of SQL queries that does not grow with the number of Blocks.

### Requirement 8: Page Update, Sharing, and Publishing

**User Story:** As an Owner, I want to rename my page, share it, and publish it, so that I can collaborate and distribute the content.

#### Acceptance Criteria

1. WHEN the Owner, an Editor, or a Super_Admin submits a new title for a Page, THE Page_Service SHALL update the Page title, subject to the validation in Requirement 5.2.
2. WHEN the Owner or a Super_Admin grants a Share_Role to a User for a Page, THE Page_Service SHALL create or update the sharing entry for that User on that Page.
3. WHEN the Owner or a Super_Admin removes a sharing entry, THE Page_Service SHALL revoke the access of that User to the Page.
4. IF the Share_Role supplied is neither `editor` nor `viewer`, THEN THE Page_Service SHALL reject the request with HTTP 400.
5. IF the target of a sharing request does not exist, is not active, or is the Owner, THEN THE Page_Service SHALL reject the request with HTTP 400.
6. WHEN the Owner or a Super_Admin sets the publish setting of a Page, THE Page_Service SHALL store the new publish setting.
7. IF an Editor or a Viewer attempts to change sharing or the publish setting, THEN THE Permission_Guard SHALL respond with HTTP 403.
8. IF a Viewer attempts to update a Page title, THEN THE Permission_Guard SHALL respond with HTTP 403.
9. WHEN a Page is updated, THE Page_Service SHALL update the update timestamp of the Page.
10. WHEN the Owner or a Super_Admin requests the sharing list of a Page, THE Page_Service SHALL return each Collaborator with the Share_Role.

### Requirement 9: Page Deletion

**User Story:** As an Owner, I want to delete my page, so that I can remove content I no longer need.

#### Acceptance Criteria

1. WHEN the Owner or a Super_Admin deletes a Page, THE Page_Service SHALL remove the Page together with its Blocks, Edit_History entries, and sharing entries.
2. IF an Editor or a Viewer attempts to delete a Page, THEN THE Permission_Guard SHALL respond with HTTP 403.
3. IF a requester with no read permission attempts to delete a Page, THEN THE Permission_Guard SHALL respond with HTTP 404.
4. WHEN a Page is deleted, THE Page_Service SHALL respond with HTTP 204.
5. WHEN a Page is deleted, THE Page_Service SHALL execute the removal in a single database transaction.

### Requirement 10: Public Access to Published Pages

**User Story:** As an anonymous visitor, I want to read a published page without logging in, so that I can view shared content publicly.

#### Acceptance Criteria

1. WHEN a request without a Token asks for a Published_Page, THE Page_Service SHALL return the Page with the Block_Tree in read-only form.
2. IF a request without a Token asks for a Page whose publish setting is false, THEN THE Page_Service SHALL respond with HTTP 404.
3. IF a request without a Token attempts any create, update, move, delete, restore, share, or publish action, THEN THE API SHALL respond with HTTP 401.
4. THE Page_Service SHALL exclude Soft_Deleted_Blocks and Edit_History from public responses.
5. THE Page_Service SHALL exclude the sharing list and Collaborator email addresses from public responses.
6. WHEN the publish setting of a Page changes to false, THE Page_Service SHALL stop serving that Page to unauthenticated requests immediately.
7. THE Page_Service SHALL serve Published_Page data on a dedicated public endpoint that does not require a Token.

### Requirement 11: Block Types and Per-Type Validation

**User Story:** As a User, I want each block type to validate its data, so that stored content is always well-formed.

#### Acceptance Criteria

1. THE Block_Service SHALL support exactly the Block_Types `heading`, `text`, `post`, `image`, `checklist`, and `toggle`.
2. IF a Block creation request specifies an unsupported Block_Type, THEN THE Block_Service SHALL reject the request with HTTP 400.
3. IF a Block update request attempts to change the Block_Type of an existing Block, THEN THE Block_Service SHALL reject the request with HTTP 400.
4. IF a Heading_Block has a level that is not an integer from 1 to 3, THEN THE Block_Service SHALL reject the request with HTTP 400.
5. IF the text of a Heading_Block is longer than 200 characters, THEN THE Block_Service SHALL reject the request with HTTP 400.
6. IF the text of a Text_Block is longer than 10,000 characters, THEN THE Block_Service SHALL reject the request with HTTP 400.
7. IF a Post_Block has no title or an empty title, THEN THE Block_Service SHALL reject the request with HTTP 400.
8. IF a Post_Block has more than 5 tags, THEN THE Block_Service SHALL reject the request with HTTP 400.
9. WHEN a Post_Block is created, THE Block_Service SHALL set the author name to the username of the requester and the created date to the current server time.
10. IF a request supplies an author name or a created date for a Post_Block, THEN THE Block_Service SHALL ignore the supplied values and keep the values recorded by the System.
11. WHEN a Post_Block is updated, THE Block_Service SHALL keep the original author name and created date.
12. IF an Image_Block does not reference an Image_File uploaded through the Upload_Service, THEN THE Block_Service SHALL reject the request with HTTP 400.
13. THE Image_Block SHALL hold an image URL, alt text, and a caption.
14. IF a Checklist_Block has more than 50 items, THEN THE Block_Service SHALL reject the request with HTTP 400.
15. IF a Checklist_Block item lacks a text string or a boolean done flag, THEN THE Block_Service SHALL reject the request with HTTP 400.
16. THE Toggle_Block SHALL hold a title and a boolean collapsed flag, and SHALL allow child Blocks of any Block_Type.
17. IF a request would create or move a Toggle_Block so that its Nesting_Level exceeds 3, THEN THE Block_Service SHALL reject the request with HTTP 422.
18. IF a request would move a Toggle_Block that has Descendant Toggle_Blocks so that any Descendant Toggle_Block would have a Nesting_Level greater than 3, THEN THE Block_Service SHALL reject the request with HTTP 422.
19. IF a request places a Block under a parent Block whose type is not `toggle`, THEN THE Block_Service SHALL reject the request with HTTP 400.
20. THE Block_Service SHALL return each validation failure with the name of the invalid field and the violated rule.

### Requirement 12: Image Upload

**User Story:** As an Editor, I want to upload images through the system, so that image blocks reference files the system controls.

#### Acceptance Criteria

1. WHEN an authenticated User with edit permission submits an Image_File, THE Upload_Service SHALL store the file and return the image URL and an image identifier.
2. IF the Image_File content type is not `image/jpeg`, `image/png`, or `image/webp`, THEN THE Upload_Service SHALL reject the upload with HTTP 415.
3. IF the Image_File size exceeds 5 MB (5,242,880 bytes), THEN THE Upload_Service SHALL reject the upload with HTTP 413.
4. THE Upload_Service SHALL verify the file type by inspecting the file content signature, in addition to the declared content type and the file extension.
5. THE Upload_Service SHALL store each Image_File under a server-generated name, not under the client-supplied file name.
6. WHEN an Image_Block is created or updated, THE Block_Service SHALL verify that the referenced image URL points to an Image_File stored by the Upload_Service.
7. WHEN a request for an uploaded image URL is received, THE Upload_Service SHALL serve the image with the correct content type.
8. IF a requester without a Token requests an Image_File that is referenced only by Blocks of unpublished Pages, THEN THE Upload_Service SHALL respond with HTTP 404.
9. THE Upload_Service SHALL record the uploader identifier for each Image_File.

### Requirement 13: Block Creation and Positioning

**User Story:** As an Editor, I want to add a block at a chosen position, so that I can structure the page.

#### Acceptance Criteria

1. WHEN the Owner, an Editor, or a Super_Admin creates a Block with the placement `top`, THE Block_Service SHALL insert the Block as the first child at the top level of the Page.
2. WHEN the Owner, an Editor, or a Super_Admin creates a Block with the placement `after` a given Block, THE Block_Service SHALL insert the Block immediately after the given Block, under the same parent.
3. WHEN the Owner, an Editor, or a Super_Admin creates a Block with the placement `inside` a given Toggle_Block, THE Block_Service SHALL insert the Block as the first child of that Toggle_Block.
4. WHERE the request omits the placement, THE Block_Service SHALL append the Block as the last Block at the top level of the Page.
5. IF the reference Block of an `after` or `inside` placement does not exist in the target Page, THEN THE Block_Service SHALL reject the request with HTTP 404.
6. IF the `inside` placement references a Block whose type is not `toggle`, THEN THE Block_Service SHALL reject the request with HTTP 400.
7. IF a Viewer or a User without access attempts to create a Block, THEN THE Permission_Guard SHALL respond with HTTP 403 for a Viewer and HTTP 404 for a User without read permission.
8. WHEN a Block is created, THE Block_Service SHALL set the Version of the Block to 1 and respond with HTTP 201 and the created Block.
9. WHEN a Block is created, THE Block_Service SHALL create an Edit_History entry of kind `create` with the before-data empty and the after-data equal to the created data.
10. WHEN a Block is created, THE Block_Service SHALL update the update timestamp of the Page.

### Requirement 14: Block Ordering with Fractional Position Keys

**User Story:** As a developer, I want block order stored so that a single move changes only one record, so that reordering scales with large pages.

#### Acceptance Criteria

1. THE Ordering_Service SHALL assign each Block a Position_Key that is unique among the Blocks sharing the same parent.
2. WHEN a Block is inserted or moved between two sibling Blocks, THE Ordering_Service SHALL generate a Position_Key that sorts strictly between the Position_Keys of those two siblings.
3. WHEN a Block is inserted or moved before the first sibling, THE Ordering_Service SHALL generate a Position_Key that sorts strictly before the Position_Key of the first sibling.
4. WHEN a Block is inserted or moved after the last sibling, THE Ordering_Service SHALL generate a Position_Key that sorts strictly after the Position_Key of the last sibling.
5. WHEN a Block is moved, THE Block_Service SHALL write the Position_Key and parent of the moved Block only, and SHALL leave the Position_Key of every other Block unchanged.
6. FOR ALL sequences of insert and move operations on a sibling list, sorting the siblings by Position_Key SHALL produce the order requested by those operations (ordering invariant).
7. IF two concurrent operations generate identical Position_Keys under the same parent, THEN THE Block_Service SHALL resolve the collision by regenerating the Position_Key of the later operation, so that Position_Keys remain unique.
8. WHEN the length of a generated Position_Key exceeds 64 characters, THE Ordering_Service SHALL rebalance the Position_Keys of the siblings under that parent in a single transaction.
9. THE System SHALL compare Position_Keys using a binary (byte-wise) collation in the SQL database so that database ordering matches application ordering.

### Requirement 15: Block Update with Optimistic Locking

**User Story:** As an Editor, I want updates to fail loudly when someone else changed the same block, so that no one's work is silently overwritten.

#### Acceptance Criteria

1. WHEN the Owner, an Editor, or a Super_Admin submits an update to a Block together with the Version the client last read, THE Block_Service SHALL apply the update and increase the Version by 1, provided the submitted Version equals the stored Version.
2. IF the submitted Version differs from the stored Version, THEN THE Block_Service SHALL respond with a Conflict_Response containing the current Block data and the current Version, and SHALL leave the stored Block unchanged.
3. IF an update request omits the Version, THEN THE Block_Service SHALL reject the request with HTTP 428.
4. THE Block_Service SHALL perform the Version comparison and the write as one atomic database operation (conditional update with `WHERE version = :submitted`).
5. WHEN two concurrent update requests carry the same Version for the same Block, THE Block_Service SHALL accept exactly one of the requests and respond to the other with a Conflict_Response.
6. IF a Viewer attempts to update a Block, THEN THE Permission_Guard SHALL respond with HTTP 403.
7. WHEN a Block is updated, THE Block_Service SHALL validate the new data using the rules of Requirement 11.
8. WHEN a Block is moved or deleted, THE Block_Service SHALL increase the Version of the moved or deleted Block by 1.
9. WHEN a move request carries a Version that differs from the stored Version of the moved Block, THE Block_Service SHALL respond with a Conflict_Response and leave the Block in place.
10. WHEN a Block is updated, THE Block_Service SHALL update the update timestamp of the Page.

### Requirement 16: Block Move

**User Story:** As an Editor, I want to reorder blocks, move them in and out of toggles, and move them to other pages, so that I can reorganize content freely.

#### Acceptance Criteria

1. WHEN the Owner, an Editor, or a Super_Admin moves a Block with a target placement of `top`, `after` a given Block, or `inside` a given Toggle_Block, THE Block_Service SHALL place the Block at the requested location within the target Page.
2. WHEN a Block is moved into a Toggle_Block, THE Block_Service SHALL set the parent of the Block to that Toggle_Block.
3. WHEN a Block is moved out of a Toggle_Block to the top level or to a different parent, THE Block_Service SHALL set the parent of the Block to the new parent or to no parent at the top level.
4. WHEN a Block is moved to a different Page, THE Block_Service SHALL change the Page of the Block and of all Descendants of the Block, and SHALL keep the parent-child relations and relative order among those Descendants.
5. IF the target parent of a move is the moved Block itself or any Descendant of the moved Block, THEN THE Block_Service SHALL reject the request with HTTP 422 and leave the Block_Tree unchanged.
6. IF the reference Block of a move is the moved Block itself, THEN THE Block_Service SHALL reject the request with HTTP 422.
7. IF the target parent of a move is a Block whose type is not `toggle`, THEN THE Block_Service SHALL reject the request with HTTP 400.
8. IF the requester lacks edit permission on the source Page or on the destination Page, THEN THE Permission_Guard SHALL reject the request and THE Block_Service SHALL leave both Pages unchanged.
9. IF the moved Block is a Soft_Deleted_Block or the reference Block is a Soft_Deleted_Block, THEN THE Block_Service SHALL respond with HTTP 404.
10. WHEN a move succeeds, THE Block_Service SHALL create an Edit_History entry of kind `move` that records the previous and the new Page, parent, and Position_Key.
11. THE Block_Service SHALL execute each move, including a move of Descendants to another Page, in a single database transaction.
12. WHEN a move succeeds, THE Block_Service SHALL update the update timestamp of every affected Page.
13. FOR ALL valid move operations, THE Block_Tree after the move SHALL contain the same set of non-deleted Blocks as before the move (invariant on block count and identifiers).

### Requirement 17: Block Deletion and Restoration

**User Story:** As an Editor, I want deleted blocks to be restorable for 7 days, so that I can recover from mistakes.

#### Acceptance Criteria

1. WHEN the Owner, an Editor, or a Super_Admin deletes a Block, THE Block_Service SHALL mark the Block and all of its Descendants as deleted and record the deletion time and the identifier of the deleting User.
2. WHEN a Block is soft-deleted, THE Block_Service SHALL retain the original parent, Position_Key, and Page of the Block.
3. THE Block_Service SHALL exclude Soft_Deleted_Blocks from the Page retrieval and Search_Service results.
4. WHEN the Owner, an Editor, or a Super_Admin restores a Soft_Deleted_Block within the Restore_Window, THE Block_Service SHALL restore the Block and the Descendants deleted together with the Block.
5. WHEN a Block is restored, THE Block_Service SHALL place the Block under its original parent at its original Position_Key.
6. IF the original Position_Key of a restored Block is held by a different sibling at restore time, THEN THE Block_Service SHALL generate a new Position_Key that preserves the original relative order against the surrounding siblings.
7. IF the original parent of a restored Block has itself been deleted, THEN THE Block_Service SHALL respond with HTTP 409 and a message instructing the requester to restore the parent first, and the Block SHALL remain deleted.
8. IF the Restore_Window of a Soft_Deleted_Block has elapsed, THEN THE Block_Service SHALL reject the restore request with HTTP 410.
9. THE System SHALL permanently remove each Soft_Deleted_Block, with its Edit_History, after the Restore_Window elapses, using a scheduled purge job that runs at least once every 24 hours.
10. WHEN a Page's Owner, an Editor, or a Super_Admin lists the deleted Blocks of a Page, THE Block_Service SHALL return the Soft_Deleted_Blocks that are within the Restore_Window.
11. IF a Viewer or a User without access attempts to delete or restore a Block, THEN THE Permission_Guard SHALL respond with HTTP 403 for a Viewer and HTTP 404 for a User without read permission.
12. WHEN a Block is deleted or restored, THE Block_Service SHALL create an Edit_History entry of kind `delete` or `restore`, respectively.
13. WHEN a Block is restored, THE Block_Service SHALL increase the Version of the restored Block by 1.
14. IF a deleted Block has been moved to Page B before being deleted, THEN THE Block_Service SHALL restore the Block to the Page where the Block was at deletion time.
15. WHEN a Block is deleted, THE Block_Service SHALL execute the marking of the Block and its Descendants in a single database transaction.

### Requirement 18: Block Edit History

**User Story:** As a User with read access, I want to see who edited a block, when, and what changed, so that I can audit changes.

#### Acceptance Criteria

1. WHEN a Block is created, updated, moved, deleted, or restored, THE Block_Service SHALL record an Edit_History entry in the same database transaction as the change.
2. THE Edit_History entry SHALL contain the Block identifier, the editor User identifier and username, the timestamp, the kind of change, the data before the change, the data after the change, and the Version after the change.
3. WHEN a requester with read permission on a Page requests the Edit_History of a Block of that Page, THE Block_Service SHALL return the entries ordered by timestamp, newest first, with pagination as in Requirement 6.3.
4. IF a requester without read permission on the Page requests the Edit_History of a Block, THEN THE Block_Service SHALL respond with HTTP 404.
5. THE Block_Service SHALL keep the Edit_History entries of a Block while the Block exists, including while the Block is a Soft_Deleted_Block within the Restore_Window.
6. IF an update request is rejected for validation or version reasons, THEN THE Block_Service SHALL record no Edit_History entry.
7. WHEN a User is deleted, THE Block_Service SHALL keep the Edit_History entries created by that User and retain the username recorded in each entry.
8. THE System SHALL prevent API clients from modifying or deleting Edit_History entries.

### Requirement 19: Full-Text Search

**User Story:** As a User, I want to search block content across all pages I can access, so that I can find information quickly.

#### Acceptance Criteria

1. WHEN an authenticated User submits a search query, THE Search_Service SHALL return Blocks whose searchable text matches the query using SQL full-text indexing.
2. THE Search_Service SHALL limit results to Blocks in Pages that the requester owns or has been granted access to, and SHALL include all Pages for a Super_Admin.
3. THE Search_Service SHALL exclude Soft_Deleted_Blocks and Descendants of Soft_Deleted_Blocks from the results.
4. THE Search_Service SHALL index the heading text, text body, post title, post body, post tags, image alt text, image caption, checklist item text, and toggle title of Blocks.
5. THE Search_Service SHALL return, for each result, the Block identifier, the Block_Type, a text snippet with the matched terms, the Page identifier, and the Page title.
6. THE Search_Service SHALL paginate results as in Requirement 6.3.
7. IF the search query is empty or longer than 200 characters, THEN THE Search_Service SHALL respond with HTTP 400.
8. WHERE the request includes a Page identifier filter, THE Search_Service SHALL limit results to that Page, provided that the requester has read permission on that Page.
9. WHEN a Block is created, updated, restored, or moved, THE Search_Service SHALL reflect the change in the search results of the next search request.
10. WHEN a Page access grant is revoked from a User, THE Search_Service SHALL exclude the Blocks of that Page from that User's results on the next search request.
11. THE Search_Service SHALL support Thai-language text queries, for matching Thai terms in Block text.
12. THE Search_Service SHALL apply the permission filter in the database query, so that results the requester may not see are never loaded into the response.

### Requirement 20: Input Validation and Error Handling

**User Story:** As an API client developer, I want consistent errors and safe handling of input, so that clients can respond correctly.

#### Acceptance Criteria

1. THE API SHALL return errors as a JSON body containing an HTTP status code, an error code, a message, and, for validation errors, a list of field-level details.
2. THE API SHALL use SQL queries with bound parameters for every value that originates from a request.
3. IF an unexpected error occurs, THEN THE API SHALL respond with HTTP 500 and a generic message, and SHALL write the error details to the server log without including them in the response.
4. IF the request body is not valid JSON, THEN THE API SHALL respond with HTTP 400.
5. IF an identifier in the URL is not a valid identifier format, THEN THE API SHALL respond with HTTP 400.
6. THE API SHALL limit the JSON request body size to 1 MB, excluding Image_File uploads.
7. THE System SHALL read secrets, including the Token signing key and database credentials, from environment variables.
8. THE API SHALL escape or sanitize text content on output or in a documented manner so that stored Block text cannot be interpreted as executable markup by API clients that render it.
9. THE API SHALL limit the number of failed login attempts per source address using rate limiting, and respond with HTTP 429 when the limit is exceeded.

### Requirement 21: Data Persistence and Schema Management

**User Story:** As a developer, I want a well-defined SQL schema with migrations, so that the database can be reproduced in any environment.

#### Acceptance Criteria

1. THE System SHALL persist Users, Pages, sharing entries, Blocks, Edit_History entries, and Image_File metadata in a SQL database (PostgreSQL or MySQL).
2. THE System SHALL define the database schema through versioned migration scripts that can be run on an empty database.
3. THE System SHALL define foreign keys among Users, Pages, Blocks, sharing entries, and Edit_History entries.
4. THE System SHALL define indexes supporting Block lookup by Page and parent ordered by Position_Key, Page lookup by Owner, sharing lookup by User, and full-text search.
5. WHEN the System starts with pending migrations, THE System SHALL apply the migrations before accepting requests.
6. THE System SHALL use database transactions for every operation that changes more than one row.

### Requirement 22: Real-Time Notifications (Optional)

**User Story:** As an Editor, I want to be notified when someone edits a page I have open, so that I can avoid conflicts.

#### Acceptance Criteria

1. WHERE real-time notifications are enabled, WHEN an authenticated User with read permission on a Page opens a Server-Sent Events connection for that Page, THE Notification_Service SHALL keep the connection open and associate it with that Page.
2. WHERE real-time notifications are enabled, WHEN a Block of a Page is created, updated, moved, deleted, or restored, THE Notification_Service SHALL send an event to every connection associated with that Page, except the connection of the User who made the change.
3. WHERE real-time notifications are enabled, THE Notification_Service SHALL include in each event the event kind, the Page identifier, the Block identifier, the new Version, the editor username, and the timestamp.
4. WHERE real-time notifications are enabled, IF a requester without read permission on a Page opens an event connection for that Page, THEN THE Notification_Service SHALL respond with HTTP 404 and open no connection.
5. WHERE real-time notifications are enabled, WHEN access of a User to a Page is revoked or the Page is deleted, THE Notification_Service SHALL close the event connections of that User for that Page.
6. WHERE real-time notifications are enabled, THE Notification_Service SHALL send a heartbeat comment at intervals of 30 seconds or less on each open connection.
7. WHERE real-time notifications are enabled, THE Notification_Service SHALL exclude Block data content from events, so that the event stream does not disclose content beyond the identifiers and metadata listed in 22.3.

### Requirement 23: API Documentation (Optional)

**User Story:** As a reviewer, I want API documentation, so that I can try every endpoint without reading the source code.

#### Acceptance Criteria

1. THE System SHALL provide API_Documentation as an OpenAPI 3 specification served by Swagger UI, or as a Postman collection stored in the repository.
2. THE API_Documentation SHALL describe every endpoint, with its method, path, authentication requirement, request schema, response schemas, and error codes.
3. THE API_Documentation SHALL include request examples for each of the six Block_Types.
4. WHERE Swagger UI is provided, THE System SHALL serve Swagger UI from the Deployment at a documented path.
5. THE API_Documentation SHALL describe how to authenticate with a Token, including the seeded test accounts of Requirement 27.

### Requirement 24: Automated Unit Tests (Optional)

**User Story:** As a reviewer, I want automated tests for the critical logic, so that I can trust ordering, moving, and concurrency behavior.

#### Acceptance Criteria

1. THE System SHALL include unit tests for the Ordering_Service covering insertion at the top, insertion between siblings, insertion at the end, repeated insertion at the same location, and Position_Key uniqueness.
2. THE System SHALL include unit tests for Block moving covering reordering, moving into a Toggle_Block, moving out of a Toggle_Block, moving to another Page with Descendants, and rejection of a move into the own Descendant.
3. THE System SHALL include unit tests for concurrent editing covering a stale Version rejected with a Conflict_Response and two simultaneous updates of which exactly one succeeds.
4. THE System SHALL include tests for permission enforcement covering Owner, Editor, Viewer, Super_Admin, a User without access, and an unauthenticated requester.
5. THE System SHALL provide a single command that runs all tests and exits with a non-zero status when any test fails.
6. THE System SHALL include property-based tests for the ordering invariant of Requirement 14.6 and the move invariant of Requirement 16.13.

### Requirement 25: Docker Compose Packaging (Optional)

**User Story:** As a reviewer, I want to start the whole system with one command, so that I can evaluate it quickly.

#### Acceptance Criteria

1. THE System SHALL provide a Docker Compose file that starts the API service and the SQL database service with the single command `docker compose up`.
2. WHEN `docker compose up` runs on an empty environment, THE System SHALL apply the database migrations and run the Seed_Script without manual steps.
3. THE System SHALL persist database data and uploaded Image_Files in named Docker volumes.
4. THE System SHALL read container configuration from environment variables with an example file `.env.example` in the repository.
5. THE API service SHALL start only after the database service reports healthy.
6. THE System SHALL expose a health-check endpoint that returns HTTP 200 when the API can reach the database.

### Requirement 26: Documentation and Repository

**User Story:** As a reviewer, I want a clear repository and README, so that I can run and evaluate the project.

#### Acceptance Criteria

1. THE System SHALL be stored in a GitHub repository that the reviewers can access.
2. THE repository SHALL contain a README that describes the project, the architecture, the database schema, the technical decisions (including the ordering strategy, the locking strategy, and the soft-delete strategy), and the instructions to run locally and with Docker Compose.
3. THE README SHALL list the environment variables with an explanation of each variable.
4. THE README SHALL list the assumptions made where the test brief is open, including the assumptions of this document.
5. THE repository SHALL exclude secrets and real credentials from the committed files.

### Requirement 27: Seed Accounts

**User Story:** As a reviewer, I want ready-made test accounts, so that I can test every role immediately.

#### Acceptance Criteria

1. WHEN the Seed_Script runs, THE System SHALL create one Super_Admin account with Activation_Status `active`.
2. WHEN the Seed_Script runs, THE System SHALL create at least one General_User account with Activation_Status `active`.
3. WHERE reviewers need a pending account to test activation, THE Seed_Script SHALL create one General_User account with Activation_Status `pending`.
4. WHEN the Seed_Script runs more than once, THE System SHALL create no duplicate accounts and SHALL keep the existing accounts unchanged.
5. THE Seed_Script SHALL store the seeded passwords as hashes using the same algorithm as Requirement 1.6.
6. WHEN the Deployment is delivered, THE delivery message SHALL list the email and password of at least the Super_Admin account and the General_User account.
7. WHERE the Seed_Script creates sample content, THE Seed_Script SHALL create at least one Page containing one Block of each Block_Type, shared with a second account as `editor` or `viewer`.

### Requirement 28: Deployment and Delivery

**User Story:** As a candidate, I want the system fully deployed with delivery information, so that reviewers can test it without local setup.

#### Acceptance Criteria

1. THE Deployment SHALL run the System on a publicly reachable HTTPS URL (the API base URL).
2. THE Deployment SHALL use a SQL database that persists data across restarts of the API service.
3. THE Deployment SHALL have the migrations applied and the Seed_Script executed.
4. THE Deployment SHALL expose the API_Documentation and the health-check endpoint at documented paths under the API base URL.
5. THE Deployment SHALL store uploaded Image_Files on persistent storage that survives restarts of the API service.
6. THE Deployment SHALL restrict cross-origin access to a configured list of allowed origins.
7. WHEN the work is submitted, THE submission SHALL include the GitHub repository link.
8. WHEN the work is submitted, THE submission SHALL include the deployed API base URL and the documentation or usage instructions.
9. WHEN the work is submitted, THE submission SHALL include at least 2 test accounts, one Super_Admin and one General_User, with credentials.
10. WHEN the work is submitted, THE Deployment SHALL accept the login of each listed test account and respond with a Token.
